<#
  ocr-vision.ps1 — Windows 版本地 OCR（Windows.Media.Ocr），契约与 macOS 的 ocr-vision 完全一致：
      ocr-vision <image> --mode json --both [--profile accurate|balanced]
  输出（UTF-8，JSON）：
      {"ok":true,"result":"识别出来的文本"}
      {"ok":false,"error":"简短原因"}
  纯本地：不联网、不写文件、不缓存。识别失败只返回错误码，不回显图片内容。
#>
param(
  [Parameter(Position = 0, Mandatory = $true)][string]$Image,
  [Parameter(ValueFromRemainingArguments = $true)]$Rest
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

function Write-Result([bool]$ok, [string]$payload) {
  if ($ok) { $obj = [ordered]@{ ok = $true; result = $payload } }
  else { $obj = [ordered]@{ ok = $false; error = $payload } }
  [Console]::Out.Write(($obj | ConvertTo-Json -Compress -Depth 4))
  [Console]::Out.Flush()
  exit 0
}

try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime | Out-Null
  $null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
  $null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType = WindowsRuntime]
  $null = [Windows.Storage.StorageFile, Windows.Foundation, ContentType = WindowsRuntime]
  $null = [Windows.Globalization.Language, Windows.Foundation, ContentType = WindowsRuntime]

  if (-not (Test-Path -LiteralPath $Image)) { Write-Result $false 'image-not-found' }
  $path = (Resolve-Path -LiteralPath $Image).Path

  # WinRT 的 IAsyncOperation 在 PowerShell 里要走 AsTask 才能等待
  $asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -like 'IAsyncOperation*'
  })[0]
  if (-not $asTask) { Write-Result $false 'winrt-await-unsupported' }

  function Await($operation, $resultType) {
    $task = $asTask.MakeGenericMethod($resultType).Invoke($null, @($operation))
    $task.Wait(-1) | Out-Null
    return $task.Result
  }

  $file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($path)) ([Windows.Storage.StorageFile])
  $stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])

  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
  if (-not $engine) {
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage([Windows.Globalization.Language]::new('zh-Hans'))
  }
  if (-not $engine) {
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage([Windows.Globalization.Language]::new('en-US'))
  }
  if (-not $engine) { Write-Result $false 'ocr-engine-unavailable' }

  $result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
  $lines = @($result.Lines | ForEach-Object { $_.Text })
  $text = [string]::Join([Environment]::NewLine, $lines)
  Write-Result $true $text
}
catch {
  $msg = $_.Exception.Message
  if ([string]::IsNullOrWhiteSpace($msg)) { $msg = 'ocr-failed' }
  if ($msg.Length -gt 200) { $msg = $msg.Substring(0, 200) }
  Write-Result $false $msg
}
