<#
.SYNOPSIS
  Builds plugins/call-tools/build/native/plugin.jar (DEX) without Gradle.

  Mirrors the official template's dexJar step: compile Kotlin with the
  Valenced API on the classpath (compile-only), then run d8 --min-api 24
  with android.jar as the library. Only this plugin's own classes are dexed;
  the Valenced API, Kotlin stdlib and coroutines come from the host loader.

.PARAMETER AndroidSdk
  Android SDK root. Defaults to $env:ANDROID_SDK_ROOT or $env:ANDROID_HOME.

.PARAMETER JavaHome
  JDK 25 home. Defaults to $env:JAVA_HOME.
#>
[CmdletBinding()]
param(
    [string]$AndroidSdk = $(if ($env:ANDROID_SDK_ROOT) { $env:ANDROID_SDK_ROOT } else { $env:ANDROID_HOME }),
    [string]$JavaHome = $env:JAVA_HOME
)

# 'Continue' + explicit $LASTEXITCODE checks: on Windows PowerShell 5.1,
# 'Stop' turns harmless native stderr (JVM warnings) into terminating errors.
$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
$pluginDir = Join-Path $root 'plugins/call-tools'
$buildDir = Join-Path $pluginDir 'build/native'
$depsDir = Join-Path $root '.tooling/deps'

function Get-ToolRoot {
    param([string]$EnvValue, [string]$FallbackGlob, [string]$Name)
    if ($EnvValue -and (Test-Path $EnvValue)) { return $EnvValue }
    $found = Get-ChildItem -Path $FallbackGlob -Directory -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($found) { return $found.FullName }
    throw "$Name not found. Set the matching environment variable or install the tool."
}

if (-not $JavaHome) {
    $JavaHome = Get-ToolRoot $env:JAVA_HOME "$env:LOCALAPPDATA\Temp\*\tools\jdk\jdk-*" 'JAVA_HOME (JDK 25)'
}
$java = Join-Path $JavaHome 'bin/java.exe'
if (-not (Test-Path $java)) { throw "java.exe not found under $JavaHome" }
$env:JAVA_HOME = $JavaHome

if (-not $AndroidSdk) {
    $AndroidSdk = Get-ToolRoot $env:ANDROID_SDK_ROOT "$env:LOCALAPPDATA\Temp\*\tools\android-sdk" 'ANDROID_SDK_ROOT'
}
$androidJar = Join-Path $AndroidSdk 'platforms/android-36/android.jar'
if (-not (Test-Path $androidJar)) { throw "android.jar not found at $androidJar (install platforms;android-36)" }
$d8 = Get-ChildItem (Join-Path $AndroidSdk 'build-tools') -Directory |
    Sort-Object Name -Descending |
    ForEach-Object { Join-Path $_.FullName 'd8.bat' } |
    Where-Object { Test-Path $_ } |
    Select-Object -First 1
if (-not $d8) { throw "d8 not found under $AndroidSdk/build-tools" }

$kotlincHome = $env:KOTLINC_HOME
if (-not $kotlincHome -or -not (Test-Path "$kotlincHome/bin/kotlinc.bat")) {
    $kotlincHome = Get-ToolRoot $env:KOTLINC_HOME "$env:LOCALAPPDATA\Temp\*\tools\kotlinc\kotlinc" 'KOTLINC_HOME'
}
$kotlinc = Join-Path $kotlincHome 'bin/kotlinc.bat'

New-Item -ItemType Directory -Force $depsDir, $buildDir | Out-Null

function Get-Dep {
    param([string]$Url, [string]$OutFile)
    if ((Test-Path $OutFile) -and (Get-Item $OutFile).Length -gt 0) { return }
    Write-Host "Downloading $Url"
    $tmp = "$OutFile.download"
    Remove-Item $tmp -Force -ErrorAction SilentlyContinue
    curl.exe --silent --show-error -L --fail -o $tmp $Url
    if ($LASTEXITCODE -ne 0) {
        Remove-Item $tmp -Force -ErrorAction SilentlyContinue
        throw "download failed: $Url"
    }
    Move-Item $tmp $OutFile -Force
}

function Get-AarClasses {
    param([string]$Url, [string]$Name)
    $aar = Join-Path $depsDir "$Name.aar"
    $jar = Join-Path $depsDir "$Name-classes.jar"
    if (Test-Path $jar) { return $jar }
    Get-Dep $Url $aar
    $extract = Join-Path $depsDir "$Name-extract"
    New-Item -ItemType Directory -Force $extract | Out-Null
    $zip = "$aar.zip"
    Copy-Item $aar $zip -Force
    Expand-Archive $zip -DestinationPath $extract -Force
    Copy-Item (Join-Path $extract 'classes.jar') $jar -Force
    return $jar
}

# Vendored Xposed API jar (compile-only): avoids depending on api.xposed.info
# at build time (unreliable from some CI networks). Source: de.robv.android.xposed:api:82.
$xposedJar = Join-Path $pluginDir 'native-api/lib/xposed-api-82.jar'
if (-not (Test-Path $xposedJar)) {
	$xposedJar = Join-Path $depsDir 'xposed-api-82.jar'
	Get-Dep 'https://api.xposed.info/de/robv/android/xposed/api/82/api-82.jar' $xposedJar
}
# Vendored compile jars (same reason as Xposed above: CI downloads of these
# artifacts proved unreliable; vendored copies are byte-identical releases).
function Get-VendoredOrDep {
	param([string]$VendoredName, [string]$DepName, [string]$Url)
	$vendored = Join-Path $pluginDir "native-api/lib/$VendoredName"
	if (Test-Path $vendored) { return $vendored }
	$dep = Join-Path $depsDir $DepName
	Get-Dep $Url $dep
	return $dep
}

$coroutinesJar = Get-VendoredOrDep 'kotlinx-coroutines-core-jvm-1.11.0.jar' 'kotlinx-coroutines-core-jvm-1.11.0.jar' 'https://repo1.maven.org/maven2/org/jetbrains/kotlinx/kotlinx-coroutines-core-jvm/1.11.0/kotlinx-coroutines-core-jvm-1.11.0.jar'
$dexkitJar = Join-Path $pluginDir 'native-api/lib/dexkit-2.3.0-classes.jar'
if (-not (Test-Path $dexkitJar)) {
	$dexkitJar = Get-AarClasses 'https://repo1.maven.org/maven2/org/luckypray/dexkit/2.3.0/dexkit-2.3.0.aar' 'dexkit-2.3.0'
}
$androidxJar = Join-Path $pluginDir 'native-api/lib/androidx-core-1.13.1-classes.jar'
if (-not (Test-Path $androidxJar)) {
	$androidxJar = Get-AarClasses 'https://maven.google.com/androidx/core/core/1.13.1/core-1.13.1.aar' 'androidx-core-1.13.1'
}

$apiClasses = Join-Path $buildDir 'api-classes'
$pluginClasses = Join-Path $buildDir 'classes'
Remove-Item $apiClasses, $pluginClasses -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force $apiClasses, $pluginClasses | Out-Null

# Invoke the compiler through java directly, not kotlinc.bat: the .bat splits
# its argument list on ';', which shreds -classpath values under some pwsh
# versions (CI treated classpath jars as source files).
$compilerCp = Join-Path $kotlincHome 'lib/*'
function Invoke-Kotlinc([string]$Classpath, [string]$Destination, [string[]]$Sources) {
	if (Test-Path (Join-Path $kotlincHome 'lib/kotlin-compiler.jar')) {
		& "$JavaHome/bin/java.exe" '-Xmx2G' "-Dkotlin.home=$kotlincHome" '-cp' $compilerCp `
			'org.jetbrains.kotlin.cli.jvm.K2JVMCompiler' '-jvm-target' '21' `
			'-classpath' $Classpath '-d' $Destination $Sources
	} else {
		& $kotlinc -jvm-target 21 -classpath $Classpath -d $Destination $Sources
	}
}

$apiSources = Get-ChildItem (Join-Path $pluginDir 'native-api') -Filter '*.kt' | ForEach-Object FullName
Write-Host 'Compiling Valenced API (compile-only)...'
Invoke-Kotlinc "$androidJar;$xposedJar;$dexkitJar;$coroutinesJar" $apiClasses $apiSources
if ($LASTEXITCODE -ne 0) { throw 'Valenced API compilation failed' }

$pluginSources = Get-ChildItem (Join-Path $pluginDir 'src/main/kotlin') -Recurse -Filter '*.kt' | ForEach-Object FullName
Write-Host 'Compiling Call Tools Kotlin...'
Invoke-Kotlinc "$apiClasses;$androidJar;$xposedJar;$dexkitJar;$coroutinesJar;$androidxJar" $pluginClasses $pluginSources
if ($LASTEXITCODE -ne 0) { throw 'Call Tools Kotlin compilation failed' }

$classFiles = Get-ChildItem $pluginClasses -Recurse -Filter '*.class' | ForEach-Object FullName
if (-not $classFiles) { throw 'no compiled classes' }

$outJar = Join-Path $buildDir 'plugin.jar'
Remove-Item $outJar -Force -ErrorAction SilentlyContinue
Write-Host "Dexing $($classFiles.Count) classes with $d8"
& $d8 --min-api 24 --lib $androidJar --output $outJar $classFiles
if ($LASTEXITCODE -ne 0) { throw 'd8 failed' }

Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [System.IO.Compression.ZipFile]::OpenRead($outJar)
$entries = $zip.Entries | ForEach-Object FullName
$zip.Dispose()
if ($entries -notcontains 'classes.dex') { throw "plugin.jar does not contain classes.dex (entries: $entries)" }
Write-Host "OK: $outJar ($((Get-Item $outJar).Length) bytes, entries: $($entries -join ', '))"
