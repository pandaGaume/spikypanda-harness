#include <node_api.h>
#include <cuda_runtime.h>
#include <cstdint>
#include <cmath>
#include <memory>
#include <unordered_map>
#include <stdexcept>
#include <string>
#include <algorithm>

static void cudaCheck(cudaError_t status) {
    if (status != cudaSuccess) throw std::runtime_error(cudaGetErrorString(status));
}
static void napiCheck(napi_status status) {
    if (status != napi_ok) throw std::runtime_error("Invalid Node-API argument or operation");
}
struct Allocation {
    void* pointer = nullptr;
    explicit Allocation(size_t bytes) { cudaCheck(cudaMalloc(&pointer, std::max(size_t(4), bytes))); }
    ~Allocation() { if (pointer) cudaFree(pointer); }
    void* take() { void* value = pointer; pointer = nullptr; return value; }
};
struct Buffer { float* pointer; size_t elements; };
struct Context {
    cudaStream_t stream = nullptr;
    cudaEvent_t start = nullptr, end = nullptr;
    cudaDeviceProp properties {};
    std::unordered_map<uint32_t, Buffer> buffers;
    uint32_t sequence = 0;
    bool closed = false;
    void close() {
        if (closed) return;
        cudaSetDevice(0);
        if (stream) cudaStreamSynchronize(stream);
        for (auto& entry : buffers) cudaFree(entry.second.pointer);
        buffers.clear();
        if (start) cudaEventDestroy(start);
        if (end) cudaEventDestroy(end);
        if (stream) cudaStreamDestroy(stream);
        closed = true;
    }
    ~Context() { close(); }
    Buffer& get(uint32_t id) {
        auto it = buffers.find(id);
        if (it == buffers.end()) throw std::runtime_error("Unknown or released CUDA allocation");
        return it->second;
    }
    uint32_t store(Allocation& allocation, size_t elements) {
        if (sequence == UINT32_MAX) throw std::runtime_error("CUDA allocation identifier exhausted");
        uint32_t ref = ++sequence;
        buffers.emplace(ref, Buffer{static_cast<float*>(allocation.pointer), elements});
        allocation.take();
        return ref;
    }
};
static napi_value undefined(napi_env env) { napi_value value; napiCheck(napi_get_undefined(env,&value)); return value; }
static napi_value number(napi_env env, double x) { napi_value value; napiCheck(napi_create_double(env,x,&value)); return value; }
static void property(napi_env env, napi_value object, const char* key, napi_value value) { napiCheck(napi_set_named_property(env,object,key,value)); }
static uint32_t integer(napi_env env, napi_value value) {
    double n; napiCheck(napi_get_value_double(env,value,&n));
    if (!std::isfinite(n) || n < 0 || n > UINT32_MAX || std::floor(n) != n) throw std::runtime_error("Expected a uint32");
    return static_cast<uint32_t>(n);
}
static Context* context(napi_env env, napi_value value) {
    void* pointer; napiCheck(napi_get_value_external(env,value,&pointer));
    auto ctx = static_cast<Context*>(pointer);
    if (!ctx || ctx->closed) throw std::runtime_error("CUDA context is closed");
    cudaCheck(cudaSetDevice(0));
    return ctx;
}
static void* typedArray(napi_env env, napi_value value, napi_typedarray_type expected, size_t& count) {
    napi_typedarray_type type; void* pointer; napi_value buffer; size_t offset;
    napiCheck(napi_get_typedarray_info(env,value,&type,&count,&pointer,&buffer,&offset));
    if (type != expected || (count && !pointer)) throw std::runtime_error("Invalid typed array");
    return pointer;
}
static void arguments(napi_env env, napi_callback_info info, size_t count, napi_value* values) {
    size_t actual = count; napiCheck(napi_get_cb_info(env,info,&actual,values,nullptr,nullptr));
    if (actual != count) throw std::runtime_error("Invalid argument count");
}
#define CALLBACK_BEGIN try {
#define CALLBACK_END } catch (const std::exception& error) { napi_throw_error(env,nullptr,error.what()); return nullptr; }

static napi_value create(napi_env env,napi_callback_info) {
    CALLBACK_BEGIN
    auto ctx = std::make_unique<Context>();
    cudaCheck(cudaSetDevice(0));
    cudaCheck(cudaGetDeviceProperties(&ctx->properties,0));
    cudaCheck(cudaStreamCreateWithFlags(&ctx->stream,cudaStreamNonBlocking));
    cudaCheck(cudaEventCreate(&ctx->start)); cudaCheck(cudaEventCreate(&ctx->end));
    napi_value value;
    napiCheck(napi_create_external(env,ctx.get(),[](napi_env,void* data,void*) { delete static_cast<Context*>(data); },nullptr,&value));
    ctx.release();
    return value;
    CALLBACK_END
}
static napi_value info(napi_env env,napi_callback_info callback) {
    CALLBACK_BEGIN
    napi_value args[1]; arguments(env,callback,1,args); auto ctx=context(env,args[0]);
    napi_value value,name; napiCheck(napi_create_object(env,&value));
    napiCheck(napi_create_string_utf8(env,ctx->properties.name,NAPI_AUTO_LENGTH,&name));
    property(env,value,"device",name);
    property(env,value,"computeMajor",number(env,ctx->properties.major));
    property(env,value,"computeMinor",number(env,ctx->properties.minor));
    int driver, runtime; cudaCheck(cudaDriverGetVersion(&driver)); cudaCheck(cudaRuntimeGetVersion(&runtime));
    property(env,value,"driverVersion",number(env,driver)); property(env,value,"runtimeVersion",number(env,runtime));
    property(env,value,"liveAllocations",number(env,ctx->buffers.size()));
    size_t bytes=0; for (auto& entry:ctx->buffers) bytes+=entry.second.elements*4;
    property(env,value,"liveBytes",number(env,static_cast<double>(bytes)));
    return value;
    CALLBACK_END
}
static napi_value upload(napi_env env,napi_callback_info callback) {
    CALLBACK_BEGIN
    napi_value args[2]; arguments(env,callback,2,args); auto ctx=context(env,args[0]);
    size_t count; auto data=typedArray(env,args[1],napi_float32_array,count);
    if (count > UINT32_MAX) throw std::runtime_error("Tensor exceeds uint32 addressing");
    Allocation allocation(count*4);
    if (count) cudaCheck(cudaMemcpy(allocation.pointer,data,count*4,cudaMemcpyHostToDevice));
    return number(env,ctx->store(allocation,count));
    CALLBACK_END
}
static napi_value download(napi_env env,napi_callback_info callback) {
    CALLBACK_BEGIN
    napi_value args[2]; arguments(env,callback,2,args); auto ctx=context(env,args[0]);
    auto& buffer=ctx->get(integer(env,args[1]));
    napi_value bytes,result; void* data;
    napiCheck(napi_create_arraybuffer(env,buffer.elements*4,&data,&bytes));
    if (buffer.elements) cudaCheck(cudaMemcpy(data,buffer.pointer,buffer.elements*4,cudaMemcpyDeviceToHost));
    napiCheck(napi_create_typedarray(env,napi_float32_array,buffer.elements,bytes,0,&result));
    return result;
    CALLBACK_END
}
static napi_value release(napi_env env,napi_callback_info callback) {
    CALLBACK_BEGIN
    napi_value args[2]; arguments(env,callback,2,args); auto ctx=context(env,args[0]);
    const auto ref=integer(env,args[1]); auto& buffer=ctx->get(ref);
    cudaCheck(cudaFree(buffer.pointer)); ctx->buffers.erase(ref);
    return undefined(env);
    CALLBACK_END
}
static napi_value close(napi_env env,napi_callback_info callback) {
    CALLBACK_BEGIN
    napi_value args[1]; arguments(env,callback,1,args);
    void* pointer; napiCheck(napi_get_value_external(env,args[0],&pointer));
    if (!pointer) throw std::runtime_error("Invalid CUDA context");
    static_cast<Context*>(pointer)->close();
    return undefined(env);
    CALLBACK_END
}

/** Dedicated tiled FP32 kernel, no PyTorch, ONNX Runtime or cuBLAS invocation. */
__global__ void tiledMatMul(const float* a,const float* b,float* out,
                           uint32_t m,uint32_t n,uint32_t k,const uint32_t* offsets) {
    __shared__ float atile[16][16];
    __shared__ float btile[16][16];
    const uint32_t row=blockIdx.y*16+threadIdx.y, col=blockIdx.x*16+threadIdx.x;
    const uint32_t abase=offsets[blockIdx.z*2], bbase=offsets[blockIdx.z*2+1];
    float sum=0;
    for (uint32_t base=0;base<k;base+=16) {
        atile[threadIdx.y][threadIdx.x] = row<m && base+threadIdx.x<k ? a[abase+row*k+base+threadIdx.x] : 0.0f;
        btile[threadIdx.y][threadIdx.x] = col<n && base+threadIdx.y<k ? b[bbase+(base+threadIdx.y)*n+col] : 0.0f;
        __syncthreads();
        #pragma unroll
        for (uint32_t j=0;j<16;j++) sum=__fmaf_rn(atile[threadIdx.y][j],btile[j][threadIdx.x],sum);
        __syncthreads();
    }
    if (row<m && col<n) out[(blockIdx.z*m+row)*n+col]=sum;
}
static napi_value matmul(napi_env env,napi_callback_info callback) {
    CALLBACK_BEGIN
    napi_value args[7]; arguments(env,callback,7,args); auto ctx=context(env,args[0]);
    auto& a=ctx->get(integer(env,args[1])); auto& b=ctx->get(integer(env,args[2]));
    uint32_t m=integer(env,args[3]), n=integer(env,args[4]), k=integer(env,args[5]);
    size_t offsetsCount; auto offsets=static_cast<uint32_t*>(typedArray(env,args[6],napi_uint32_array,offsetsCount));
    if (offsetsCount%2) throw std::runtime_error("Invalid MatMul offsets");
    size_t batches=offsetsCount/2;
    uint64_t count=uint64_t(batches)*m*n;
    if (count>UINT32_MAX) throw std::runtime_error("Output exceeds uint32 addressing");
    const uint64_t gx=(uint64_t(n)+15)/16, gy=(uint64_t(m)+15)/16;
    if (count && (gx>ctx->properties.maxGridSize[0] || gy>ctx->properties.maxGridSize[1] || batches>ctx->properties.maxGridSize[2]))
        throw std::runtime_error("MatMul exceeds CUDA dispatch limits");
    for (size_t batch=0;batch<batches;batch++) {
        if (uint64_t(offsets[batch*2])+uint64_t(m)*k>a.elements || uint64_t(offsets[batch*2+1])+uint64_t(k)*n>b.elements)
            throw std::runtime_error("MatMul input allocation size differs");
    }
    Allocation output(static_cast<size_t>(count)*4);
    float ms=0;
    if (count) {
        Allocation deviceOffsets(offsetsCount*4);
        cudaCheck(cudaMemcpy(deviceOffsets.pointer,offsets,offsetsCount*4,cudaMemcpyHostToDevice));
        cudaCheck(cudaEventRecord(ctx->start,ctx->stream));
        tiledMatMul<<<dim3(static_cast<unsigned>(gx),static_cast<unsigned>(gy),static_cast<unsigned>(batches)),dim3(16,16),0,ctx->stream>>>(
            a.pointer,b.pointer,static_cast<float*>(output.pointer),m,n,k,static_cast<uint32_t*>(deviceOffsets.pointer));
        cudaCheck(cudaGetLastError());
        cudaCheck(cudaEventRecord(ctx->end,ctx->stream));
        cudaCheck(cudaEventSynchronize(ctx->end));
        cudaCheck(cudaEventElapsedTime(&ms,ctx->start,ctx->end));
    }
    napi_value result; napiCheck(napi_create_object(env,&result));
    property(env,result,"ref",number(env,ctx->store(output,static_cast<size_t>(count))));
    property(env,result,"gpuMilliseconds",number(env,ms));
    return result;
    CALLBACK_END
}
static napi_value initialize(napi_env env,napi_value exports) {
    const napi_property_descriptor properties[]={
        {"create",nullptr,create,nullptr,nullptr,nullptr,napi_default,nullptr},
        {"info",nullptr,info,nullptr,nullptr,nullptr,napi_default,nullptr},
        {"upload",nullptr,upload,nullptr,nullptr,nullptr,napi_default,nullptr},
        {"download",nullptr,download,nullptr,nullptr,nullptr,napi_default,nullptr},
        {"release",nullptr,release,nullptr,nullptr,nullptr,napi_default,nullptr},
        {"matmul",nullptr,matmul,nullptr,nullptr,nullptr,napi_default,nullptr},
        {"close",nullptr,close,nullptr,nullptr,nullptr,napi_default,nullptr},
    };
    napi_define_properties(env,exports,sizeof(properties)/sizeof(properties[0]),properties);
    return exports;
}
NAPI_MODULE(NODE_GYP_MODULE_NAME,initialize)
