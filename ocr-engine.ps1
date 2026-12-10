param(
  [string]$RequestPath = "ocr-request.json",
  [string]$ResultPath = "ocr-result.json",
  [string]$StopPath = "ocr-stop"
)
$ErrorActionPreference = "Stop"
$Root = $PSScriptRoot
Add-Type -AssemblyName System.Runtime.WindowsRuntime

[Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime] | Out-Null
[Windows.Storage.FileAccessMode, Windows.Storage, ContentType = WindowsRuntime] | Out-Null
[Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime] | Out-Null
[Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
[Windows.Globalization.Language, Windows.Globalization, ContentType = WindowsRuntime] | Out-Null

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]
function Await-WinRT($WinRtTask, $ResultType) {
  $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
  $netTask = $asTask.Invoke($null, @($WinRtTask))
  $netTask.Wait(-1) | Out-Null
  $netTask.Result
}

$lang = New-Object Windows.Globalization.Language "zh-Hans-CN"
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)
if (-not $engine) { throw "OCR engine not available" }

function Invoke-OcrFile([string]$path) {
  $full = [System.IO.Path]::GetFullPath($path)
  $file = Await-WinRT ([Windows.Storage.StorageFile]::GetFileFromPathAsync($full)) ([Windows.Storage.StorageFile])
  $stream = Await-WinRT ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  $decoder = Await-WinRT ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $bitmap = Await-WinRT ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
  $result = Await-WinRT ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
  $lines = @()
  foreach ($line in $result.Lines) {
    if (-not $line.Words -or $line.Words.Count -eq 0) { continue }
    $x = 1e9; $y = 1e9; $x2 = 0; $y2 = 0
    foreach ($wd in $line.Words) {
      $br = $wd.BoundingRect
      if ($br.X -lt $x) { $x = $br.X }
      if ($br.Y -lt $y) { $y = $br.Y }
      if (($br.X + $br.Width) -gt $x2) { $x2 = $br.X + $br.Width }
      if (($br.Y + $br.Height) -gt $y2) { $y2 = $br.Y + $br.Height }
    }
    $lines += [pscustomobject]@{ text = $line.Text; x = [int]$x; y = [int]$y; x2 = [int]$x2; y2 = [int]$y2 }
  }
  return $lines
}

$reqFull = Join-Path $Root $RequestPath
$resFull = Join-Path $Root $ResultPath
$stopFull = Join-Path $Root $StopPath
$logFull = Join-Path $Root "ocr-engine.log"
$lastId = -1
$utf8 = New-Object System.Text.UTF8Encoding($false)
function Write-EngineLog([string]$m) { try { Add-Content -LiteralPath $logFull -Value ((Get-Date).ToString("s") + " " + $m) -Encoding UTF8 } catch {} }
Write-EngineLog ("engine start root=" + $Root + " req=" + $reqFull)
while (-not (Test-Path -LiteralPath $stopFull)) {
  try {
    if (Test-Path -LiteralPath $reqFull) {
      $req = Get-Content -LiteralPath $reqFull -Raw -Encoding UTF8 | ConvertFrom-Json
      $id = [int]$req.id
      if ($id -ne $lastId -and $req.path) {
        Write-EngineLog ("request id=" + $id + " path=" + $req.path)
        $lines = @(Invoke-OcrFile ([string]$req.path))
        $out = [ordered]@{ id = $id; ok = $true; lines = $lines; width = 0; height = 0; error = $null }
        $tmp = $resFull + ".tmp"
        [System.IO.File]::WriteAllText($tmp, ($out | ConvertTo-Json -Depth 6 -Compress), $utf8)
        Move-Item -LiteralPath $tmp -Destination $resFull -Force
        $lastId = $id
        Write-EngineLog ("result id=" + $id + " lines=" + $lines.Count)
      }
    }
  } catch {
    Write-EngineLog ("error: " + $_.Exception.Message)
    try {
      $err = [ordered]@{ id = $lastId; ok = $false; lines = @(); error = $_.Exception.Message }
      [System.IO.File]::WriteAllText(($resFull + ".tmp"), ($err | ConvertTo-Json -Depth 4 -Compress), $utf8)
      Move-Item -LiteralPath ($resFull + ".tmp") -Destination $resFull -Force
    } catch {}
  }
  Start-Sleep -Milliseconds 50
}
Write-EngineLog "engine stopped"