param([string]$OutDir = "C:\Users\ellio\.dsh\media-spike\phase0b\audio")
$ErrorActionPreference = "Stop"
$base = $OutDir
New-Item -ItemType Directory -Force -Path $base | Out-Null
Add-Type -AssemblyName System.Speech
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
$voices = $s.GetInstalledVoices() | ForEach-Object { $_.VoiceInfo.Name }
Write-Output ("installedVoices=" + ($voices -join "; "))
if ($voices -contains "Microsoft Zira Desktop") { $s.SelectVoice("Microsoft Zira Desktop") }
$s.Rate = 0
$s.SetOutputToWaveFile("$base\tts.wav")
$s.Speak("Please remember to water the plants on the balcony before the meeting starts at three o clock.")
$s.Dispose()
Write-Output "tts.wav written"