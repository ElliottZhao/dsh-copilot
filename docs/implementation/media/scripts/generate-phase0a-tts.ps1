param(
  [Parameter(Mandatory = $true)][string]$OutDir
)

# Local-only, reproducible fixture generation. Uses the Windows System.Speech
# voices already installed on the machine; installs nothing and writes only
# below $OutDir. The committed 16 kHz mono fixture is built from these turns by
# build-phase0a-fixture.mjs.
Add-Type -AssemblyName System.Speech
$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

$turns = @(
  @{ id = 't1'; speaker = 'SPK_A'; voice = 'Microsoft Huihui Desktop'; language = 'zh-CN'; text = '大家好，欢迎参加今天的项目评审。我们先确认本季度的交付目标。' },
  @{ id = 't2'; speaker = 'SPK_B'; voice = 'Microsoft Zira Desktop'; language = 'en-US'; text = 'Thanks everyone. Please review the local audio evidence and note the exact time of each decision.' },
  @{ id = 't3'; speaker = 'SPK_A'; voice = 'Microsoft Huihui Desktop'; language = 'zh-CN'; text = '第二项议题是模型部署。我们要验证离线环境中的速度、准确率和显存占用。' },
  @{ id = 't4'; speaker = 'SPK_B'; voice = 'Microsoft Zira Desktop'; language = 'en-US'; text = 'We tested version twelve point four on the laptop GPU. The final deadline is Friday afternoon.' }
)

$format = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
$manifest = @()
foreach ($turn in $turns) {
  $wav = Join-Path $OutDir ($turn.id + '.wav')
  $synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
  try {
    $synth.SelectVoice($turn.voice)
    $synth.Rate = 0
    $synth.Volume = 100
    $synth.SetOutputToWaveFile($wav, $format)
    $synth.Speak($turn.text)
  } finally {
    $synth.Dispose()
  }
  $manifest += [pscustomobject]$turn
}
$manifest | ConvertTo-Json -Depth 4 | Set-Content -Encoding UTF8 (Join-Path $OutDir 'turns.json')
Write-Output ('Wrote ' + $manifest.Count + ' TTS turns to ' + $OutDir)
