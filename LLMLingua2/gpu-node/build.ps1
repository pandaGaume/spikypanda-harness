param(
    [string]$CudaRoot = $env:CUDA_PATH,
    [string]$VisualStudioRoot = 'C:/Program Files/Microsoft Visual Studio/2022/Community',
    [string]$NodeHeaders = "$env:LOCALAPPDATA/node-gyp/Cache/22.20.0",
    [string]$Architecture = 'sm_89'
)
$ErrorActionPreference = 'Stop'
if (-not $CudaRoot) { $CudaRoot = 'C:/Program Files/NVIDIA GPU Computing Toolkit/CUDA/v13.1' }
$taskRoot = $PSScriptRoot
$taskBuild = Join-Path $taskRoot 'build'
New-Item -ItemType Directory -Force -Path $taskBuild | Out-Null
$taskNvcc = Join-Path $CudaRoot 'bin/nvcc.exe'
$taskVcVars = Join-Path $VisualStudioRoot 'VC/Auxiliary/Build/vcvars64.bat'
$taskInclude = Join-Path $NodeHeaders 'include/node'
$taskNodeLib = Join-Path $NodeHeaders 'x64/node.lib'
foreach ($taskRequired in @($taskNvcc,$taskVcVars,$taskNodeLib,(Join-Path $taskInclude 'node_api.h'))) {
    if (-not (Test-Path -LiteralPath $taskRequired)) { throw "Missing native build dependency: $taskRequired" }
}
$taskSource = Join-Path $taskRoot 'native/matmul.cu'
$taskOutput = Join-Path $taskBuild 'matmul.node'
$taskCommand = Join-Path $taskBuild 'compile.cmd'
$taskLines = @(
    '@echo off',
    "call `"$taskVcVars`" >nul",
    'if errorlevel 1 exit /b 1',
    "`"$taskNvcc`" -shared -O3 -std=c++17 -arch=$Architecture -DNODE_GYP_MODULE_NAME=matmul -DNAPI_VERSION=8 -I`"$taskInclude`" `"$taskSource`" `"$taskNodeLib`" -o `"$taskOutput`" -Xcompiler /MD,/EHsc",
    'exit /b %errorlevel%'
)
Set-Content -LiteralPath $taskCommand -Value $taskLines -Encoding ascii
Push-Location $taskBuild
try {
    & $env:ComSpec /d /c $taskCommand
    if ($LASTEXITCODE -ne 0) { throw "Native CUDA addon build failed ($LASTEXITCODE)" }
} finally { Pop-Location }
Write-Output "Built $taskOutput"
