<#
.SYNOPSIS
  Compiles the pure-JVM recorder core with its tests and runs them.
#>
[CmdletBinding()]
param([string]$JavaHome = $env:JAVA_HOME)

# 'Continue' + explicit $LASTEXITCODE checks (native stderr must not terminate).
$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot

if (-not $JavaHome) {
    $found = Get-ChildItem "$env:LOCALAPPDATA\Temp\*\tools\jdk\jdk-*" -Directory -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($found) { $JavaHome = $found.FullName }
}
if (-not $JavaHome) { throw 'JAVA_HOME not set and no local JDK found' }
$env:JAVA_HOME = $JavaHome

$kotlincHome = $env:KOTLINC_HOME
if (-not $kotlincHome -or -not (Test-Path "$kotlincHome/bin/kotlinc.bat")) {
    $foundKotlinc = Get-ChildItem "$env:LOCALAPPDATA\Temp\*\tools\kotlinc\kotlinc" -Directory -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($foundKotlinc) { $kotlincHome = $foundKotlinc.FullName }
}
if (-not $kotlincHome) { throw 'KOTLINC_HOME not set and no local kotlinc found' }
$kotlinc = Join-Path $kotlincHome 'bin/kotlinc.bat'

$out = Join-Path $root 'build/kotlin-tests'
Remove-Item $out -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force $out | Out-Null

& $kotlinc -jvm-target 21 -d $out `
    (Join-Path $root 'plugins/call-tools/src/main/kotlin/dev/valenced/calltools/TimelineMath.kt') `
    (Join-Path $root 'plugins/call-tools/src/main/kotlin/dev/valenced/calltools/FilePathGuard.kt') `
    (Join-Path $root 'plugins/call-tools/src/main/kotlin/dev/valenced/calltools/BoundedOutputStream.kt') `
    (Join-Path $root 'tests/kotlin/TimelineMathTest.kt')
if ($LASTEXITCODE -ne 0) { throw 'test compilation failed' }

& (Join-Path $JavaHome 'bin/java.exe') -cp "$out;$kotlincHome/lib/kotlin-stdlib.jar" dev.valenced.calltools.tests.TimelineMathTestKt
if ($LASTEXITCODE -ne 0) { throw 'recorder tests failed' }
Write-Host 'OK: recorder JVM tests passed'
