// Independent scalar microkernel inspired by GEMM blocking and weight packing.
// This is not a translation of MLAS assembly or SIMD instructions.
export const TILE = 4;
export function packRight(data, batches, k, n) {
    const panels = Math.ceil(n / TILE);
    const packed = new Float32Array(batches * panels * k * TILE);
    for (let b=0; b<batches; b++) for (let p=0; p<panels; p++) for (let h=0; h<k; h++) {
        const dst=((b*panels+p)*k+h)*TILE, src=(b*k+h)*n+p*TILE;
        for (let j=0;j<TILE;j++) packed[dst+j] = p*TILE+j<n ? data[src+j] : 0;
    }
    return packed;
}
export function computeTiles(a, packed, output, plan, first=0, end=plan.jobs) {
    const {m,n,k,rowTiles,panels,batchA,batchB} = plan;
    for (let job=first;job<end;job++) {
        const p=job%panels, r=Math.floor(job/panels)%rowTiles, batch=Math.floor(job/(panels*rowTiles));
        const row=r*TILE,col=p*TILE, abase=batchA[batch]*m*k+row*k, bbase=(batchB[batch]*panels+p)*k*TILE;
        let s00=0,s01=0,s02=0,s03=0,s10=0,s11=0,s12=0,s13=0,s20=0,s21=0,s22=0,s23=0,s30=0,s31=0,s32=0,s33=0;
        for (let h=0;h<k;h++) {
            const q=bbase+h*TILE, b0=packed[q],b1=packed[q+1],b2=packed[q+2],b3=packed[q+3];
            const a0=a[abase+h],a1=row+1<m?a[abase+k+h]:0,a2=row+2<m?a[abase+2*k+h]:0,a3=row+3<m?a[abase+3*k+h]:0;
            s00+=a0*b0;s01+=a0*b1;s02+=a0*b2;s03+=a0*b3;
            s10+=a1*b0;s11+=a1*b1;s12+=a1*b2;s13+=a1*b3;
            s20+=a2*b0;s21+=a2*b1;s22+=a2*b2;s23+=a2*b3;
            s30+=a3*b0;s31+=a3*b1;s32+=a3*b2;s33+=a3*b3;
        }
        const base=batch*m*n+row*n+col;
        output[base]=s00;if(col+1<n)output[base+1]=s01;if(col+2<n)output[base+2]=s02;if(col+3<n)output[base+3]=s03;
        if(row+1<m){output[base+n]=s10;if(col+1<n)output[base+n+1]=s11;if(col+2<n)output[base+n+2]=s12;if(col+3<n)output[base+n+3]=s13;}
        if(row+2<m){output[base+2*n]=s20;if(col+1<n)output[base+2*n+1]=s21;if(col+2<n)output[base+2*n+2]=s22;if(col+3<n)output[base+2*n+3]=s23;}
        if(row+3<m){output[base+3*n]=s30;if(col+1<n)output[base+3*n+1]=s31;if(col+2<n)output[base+3*n+2]=s32;if(col+3<n)output[base+3*n+3]=s33;}
    }
}
