<#
.SYNOPSIS
  Starhive Windows Hub / Broker 节点原生一键安装与修复脚本（win32-x64，无需 WSL 或管理员权限）。

.DESCRIPTION
  1. 从 GitHub Releases（或本地 -ArtifactDir）下载/读取 win32-x64 签名三件套（broker / runtime / launcher）；
  2. 强制核验信任根公钥、Ed25519 manifest.sig 签名、manifest.name / manifest.platform 与 SHA-256 哈希；
  3. 解压至 %LOCALAPPDATA%\starhive-broker2\releases\<ver>，用免管理员 NTFS Junction 切换 current 并写入无 BOM current-release.txt；
  4. 调用 `main.mjs trust add` 落盘 `state\trust.json` 闭环自更新信任链；
  5. 幂等注册当前用户登录自启计划任务（StarhivePtyHost & StarhiveBroker），修复安装仅重载 Broker，不中断运行中的 ConPTY 会话。
#>
[CmdletBinding()]
param(
  [string]$Repo = "grassX1998/starhive",
  [string]$Version = "latest",
  [string]$Root = (Join-Path $env:LOCALAPPDATA "starhive-broker2"),
  [string]$TrustKeyPath = "",
  [string]$TrustKeySha256 = "",
  [string]$RuntimeSha256 = "",
  [switch]$TrustDownloadedKey,
  [string]$ArtifactDir = "",
  [string]$Proxy = "",
  [switch]$NoStart
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

# 与 scripts/net/constants.mjs 中的 TAILSCALE_VERSION 保持一致，避免跨版本 WireGuard 握手不兼容
$ExpectedTailscaleVersion = "1.104.4"

$Root = $Root.TrimEnd('\', '/')
if ([string]::IsNullOrWhiteSpace($Root)) {
  throw "Invalid -Root directory"
}

function Write-Info([string]$Msg) { Write-Host "[starhive-win] $Msg" -ForegroundColor Cyan }
function Write-Warn([string]$Msg) { Write-Host "[starhive-win] WARN: $Msg" -ForegroundColor Yellow }

function Ensure-Dir([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) {
    New-Item -ItemType Directory -Path $Path -Force | Out-Null
  }
}

function Write-Utf8NoBom([string]$Path, [string]$Content) {
  $utf8NoBom = [System.Text.UTF8Encoding]::new($false)
  [System.IO.File]::WriteAllText($Path, $Content, $utf8NoBom)
}

function Sync-CommittedUpdateTxn(
  [string]$StateDir,
  [string]$PreviousRef,
  [string]$TargetRef,
  [string]$Version
) {
  Ensure-Dir $StateDir
  $txnPath = Join-Path $StateDir "update-txn.json"
  $nextGen = 0
  $fromRef = if ([string]::IsNullOrWhiteSpace($PreviousRef)) { $null } else { $PreviousRef.Trim() }

  if (Test-Path -LiteralPath $txnPath) {
    try {
      $existing = Get-Content -LiteralPath $txnPath -Raw | ConvertFrom-Json
      if ($null -ne $existing.gen -and [int]$existing.gen -ge 0) {
        $nextGen = [int]$existing.gen
      }
      if ($null -eq $fromRef -and $existing.to -is [string] -and -not [string]::IsNullOrWhiteSpace($existing.to)) {
        $fromRef = $existing.to.Trim()
      }
    } catch {
      Write-Warn "Existing state/update-txn.json is unreadable or corrupt; overwriting with committed transaction for $TargetRef."
    }
  }

  $nowIso = [DateTime]::UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ")
  $txnObj = [ordered]@{
    txnId     = "install-win-" + [guid]::NewGuid().ToString("N").Substring(0, 12)
    from      = $fromRef
    to        = $TargetRef
    phase     = "committed"
    gen       = $nextGen
    startedAt = $nowIso
    updatedAt = $nowIso
    meta      = [ordered]@{
      source  = "install-win.ps1"
      version = $Version
    }
  }
  $json = ($txnObj | ConvertTo-Json -Depth 4) + "`n"
  $tmpTxn = Join-Path $StateDir (".update-txn.json.tmp-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
  try {
    Write-Utf8NoBom $tmpTxn $json
    Move-Item -LiteralPath $tmpTxn -Destination $txnPath -Force
  } finally {
    if (Test-Path -LiteralPath $tmpTxn) {
      Remove-Item -LiteralPath $tmpTxn -Force -ErrorAction SilentlyContinue
    }
  }
}

function ConvertTo-VbsStringLiteral([string]$Value) {
  if ($Value -match "[\r\n\0]") {
    throw "Refusing to write VBScript wrapper containing control newline/NUL characters."
  }
  return $Value.Replace('"', '""')
}

function Write-HiddenLaunchVbs(
  [string]$Path,
  [string]$ExePath,
  [string]$Arguments,
  [string]$WorkingDirectory,
  [string]$LogPath = ""
) {
  $escapedDir = ConvertTo-VbsStringLiteral $WorkingDirectory
  if (-not [string]::IsNullOrWhiteSpace($LogPath)) {
    $innerCmd = "`"$ExePath`" $Arguments >> `"$LogPath`" 2>&1"
    $escapedSuffix = ConvertTo-VbsStringLiteral " /d /s /c `"$innerCmd`""
    $lines = @(
      'Option Explicit',
      'Dim shell, comSpec, exitCode',
      'Set shell = CreateObject("WScript.Shell")',
      "shell.CurrentDirectory = `"$escapedDir`"",
      'comSpec = shell.ExpandEnvironmentStrings("%ComSpec%")',
      'If comSpec = "" Or comSpec = "%ComSpec%" Then comSpec = "cmd.exe"',
      "exitCode = shell.Run(`"`"`"`" & comSpec & `"`"`"$escapedSuffix`", 0, True)",
      'WScript.Quit exitCode'
    )
  } else {
    $escapedCmd = ConvertTo-VbsStringLiteral "`"$ExePath`" $Arguments"
    $lines = @(
      'Option Explicit',
      'Dim shell, exitCode',
      'Set shell = CreateObject("WScript.Shell")',
      "shell.CurrentDirectory = `"$escapedDir`"",
      "exitCode = shell.Run(`"$escapedCmd`", 0, True)",
      'WScript.Quit exitCode'
    )
  }
  $content = ($lines -join "`r`n") + "`r`n"
  # 使用 UTF-16 LE with BOM，确保 Windows wscript.exe 在任意系统代码页下都能准确解析 Unicode 路径。
  $utf16LeBom = [System.Text.UnicodeEncoding]::new($false, $true)
  $tmpPath = "$Path.tmp-" + [guid]::NewGuid().ToString("N").Substring(0, 8)
  try {
    [System.IO.File]::WriteAllText($tmpPath, $content, $utf16LeBom)
    Move-Item -LiteralPath $tmpPath -Destination $Path -Force
  } finally {
    if (Test-Path -LiteralPath $tmpPath) {
      Remove-Item -LiteralPath $tmpPath -Force -ErrorAction SilentlyContinue
    }
  }
}

function Invoke-TarExtract([string]$ArchivePath, [string]$DestDir) {
  Ensure-Dir $DestDir
  & tar -xzf $ArchivePath -C $DestDir
  if ($LASTEXITCODE -ne 0) {
    throw "tar extraction failed for $ArchivePath (exit $LASTEXITCODE)"
  }
}

function Invoke-WebDownload([string]$Url, [string]$OutFile) {
  $params = @{ Uri = $Url; OutFile = $OutFile; UseBasicParsing = $true }
  if ($Proxy -ne "") { $params["Proxy"] = $Proxy }
  Invoke-WebRequest @params
}

function Verify-SignedArtifact(
  [string]$NodeExe,
  [string]$TgzPath,
  [string]$ManifestPath,
  [string]$SigPath,
  [string]$PubKeyPath,
  [string]$ExpectedName,
  [string]$ExpectedPlatform
) {
  $verifyJs = @'
const crypto = require("node:crypto");
const fs = require("node:fs");
const [tgzPath, manifestPath, sigPath, pubKeyPath, expectedName, expectedPlatform] = process.argv.slice(2);
const manifestBytes = fs.readFileSync(manifestPath);
const sig = Buffer.from(fs.readFileSync(sigPath, "utf8").trim(), "base64");
const pubKey = fs.readFileSync(pubKeyPath, "utf8");
if (!crypto.verify(null, manifestBytes, pubKey, sig)) {
  console.error("Ed25519 signature verification failed for " + manifestPath);
  process.exit(2);
}
const manifest = JSON.parse(manifestBytes.toString("utf8"));
if (manifest.name !== expectedName) {
  console.error("Manifest name mismatch: expected " + expectedName + ", got " + manifest.name);
  process.exit(4);
}
if (manifest.platform !== expectedPlatform) {
  console.error("Manifest platform mismatch: expected " + expectedPlatform + ", got " + manifest.platform);
  process.exit(5);
}
const actualHash = crypto.createHash("sha256").update(fs.readFileSync(tgzPath)).digest("hex");
if (actualHash !== manifest.sha256) {
  console.error("SHA-256 mismatch: expected " + manifest.sha256 + ", got " + actualHash);
  process.exit(3);
}
console.log("VERIFIED:" + manifest.name + ":" + manifest.version + ":" + manifest.platform);
'@
  # Windows PowerShell 5.1 向原生进程传参时会剥离内联字符串中的双引号，改为落盘临时 .cjs 脚本执行。
  $verifyScriptPath = Join-Path ([System.IO.Path]::GetTempPath()) ("starhive-verify-" + [guid]::NewGuid().ToString("N").Substring(0, 8) + ".cjs")
  try {
    Write-Utf8NoBom $verifyScriptPath $verifyJs
    & $NodeExe $verifyScriptPath $TgzPath $ManifestPath $SigPath $PubKeyPath $ExpectedName $ExpectedPlatform
    if ($LASTEXITCODE -ne 0) {
      throw "Artifact signature/manifest verification failed for $TgzPath (exit $LASTEXITCODE)"
    }
  } finally {
    if (Test-Path -LiteralPath $verifyScriptPath) {
      Remove-Item -LiteralPath $verifyScriptPath -Force -ErrorAction SilentlyContinue
    }
  }
}

function Check-TailscaleVersionCompatibility {
  $tsExe = $null
  $tsCmd = Get-Command tailscale -ErrorAction SilentlyContinue
  if ($null -ne $tsCmd) {
    $tsExe = $tsCmd.Source
  } elseif ($env:ProgramFiles) {
    $defaultTs = Join-Path $env:ProgramFiles "Tailscale\tailscale.exe"
    if (Test-Path -LiteralPath $defaultTs) { $tsExe = $defaultTs }
  }
  if (-not $tsExe) { return }
  try {
    $verLine = (& $tsExe version 2>$null | Select-Object -First 1)
    if ($verLine -and ($verLine -match '(\d+\.\d+\.\d+)')) {
      $actualVer = $Matches[1]
      if ($actualVer -ne $ExpectedTailscaleVersion) {
        Write-Warn "Detected Tailscale $actualVer, which differs from this Starhive release's pinned version $ExpectedTailscaleVersion. Mixed versions (e.g. 1.106.x post-quantum hybrid WireGuard handshake vs 1.104.4) cause data-plane packet drops (Received invalid initiation message). Install the pinned MSI: https://pkgs.tailscale.com/stable/tailscale-setup-$ExpectedTailscaleVersion-amd64.msi"
      } else {
        Write-Info "Tailscale version $actualVer matches pinned cluster baseline $ExpectedTailscaleVersion."
      }
    }
  } catch {
    # 探测失败不阻断安装
  }
}

function Switch-NtfsJunction([string]$LinkPath, [string]$TargetDir) {
  $absTarget = [System.IO.Path]::GetFullPath($TargetDir)
  $parent = Split-Path -Parent $LinkPath
  Ensure-Dir $parent
  $tmpLink = Join-Path $parent (".current.tmp-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
  $backupLink = Join-Path $parent (".current.old-" + [guid]::NewGuid().ToString("N").Substring(0, 8))

  New-Item -ItemType Junction -Path $tmpLink -Target $absTarget | Out-Null
  $movedOld = $false
  $existingItem = Get-Item -LiteralPath $LinkPath -Force -ErrorAction SilentlyContinue
  if ($null -ne $existingItem) {
    Move-Item -LiteralPath $LinkPath -Destination $backupLink -Force
    $movedOld = $true
  }
  try {
    Move-Item -LiteralPath $tmpLink -Destination $LinkPath -Force
    if ($movedOld) {
      $backupItem = Get-Item -LiteralPath $backupLink -Force -ErrorAction SilentlyContinue
      if ($null -ne $backupItem) {
        if ($backupItem.PSIsContainer) {
          $isReparse = ($backupItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0
          [System.IO.Directory]::Delete($backupLink, (-not $isReparse))
        } else {
          Remove-Item -LiteralPath $backupLink -Force
        }
      }
    }
  } catch {
    if (
      $movedOld -and
      $null -ne (Get-Item -LiteralPath $backupLink -Force -ErrorAction SilentlyContinue) -and
      $null -eq (Get-Item -LiteralPath $LinkPath -Force -ErrorAction SilentlyContinue)
    ) {
      Move-Item -LiteralPath $backupLink -Destination $LinkPath -Force
    }
    if ($null -ne (Get-Item -LiteralPath $tmpLink -Force -ErrorAction SilentlyContinue)) {
      [System.IO.Directory]::Delete($tmpLink, $false)
    }
    throw
  }
}

function Get-ArtifactSemverSortKey([string]$FileName) {
  $stem = $FileName -replace '-(win32-x64|any)\.tgz$', ''
  $stem = $stem -replace '-win32-x64$', ''
  if ($stem -match '(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$') {
    $isStable = if ($Matches[4]) { 0 } else { 1 }
    $pre = if ($Matches[4]) { $Matches[4] } else { '' }
    return [pscustomobject]@{
      Major    = [int]$Matches[1]
      Minor    = [int]$Matches[2]
      Patch    = [int]$Matches[3]
      IsStable = $isStable
      Pre      = $pre
    }
  }
  return [pscustomobject]@{ Major = -1; Minor = -1; Patch = -1; IsStable = 0; Pre = '' }
}

function Select-LatestArtifact([string]$Dir, [string]$Filter) {
  $candidates = @(Get-ChildItem -LiteralPath $Dir -Filter $Filter -File -ErrorAction SilentlyContinue)
  if ($candidates.Count -eq 0) { return $null }
  if ($candidates.Count -eq 1) { return $candidates[0] }
  return ($candidates | Sort-Object -Descending -Property @(
    { (Get-ArtifactSemverSortKey $_.Name).Major },
    { (Get-ArtifactSemverSortKey $_.Name).Minor },
    { (Get-ArtifactSemverSortKey $_.Name).Patch },
    { (Get-ArtifactSemverSortKey $_.Name).IsStable },
    { (Get-ArtifactSemverSortKey $_.Name).Pre },
    { $_.Name }
  ) | Select-Object -First 1)
}

function Install-RuntimeNode([string]$StageNode, [string]$DestNode) {
  $newSha = (Get-FileHash -LiteralPath $StageNode -Algorithm SHA256).Hash.ToLowerInvariant()
  $oldNode = $null
  if (Test-Path -LiteralPath $DestNode) {
    $curSha = (Get-FileHash -LiteralPath $DestNode -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($curSha -eq $newSha) {
      Write-Info "Runtime node.exe already up to date (skipping replace to keep running processes untouched)."
      return
    }
    # Windows 允许对运行中的 .exe 执行重命名而不触发 ERROR_SHARING_VIOLATION
    $oldNode = "$DestNode.old." + [guid]::NewGuid().ToString("N").Substring(0, 8)
    Move-Item -LiteralPath $DestNode -Destination $oldNode -Force
  }
  try {
    Copy-Item -LiteralPath $StageNode -Destination $DestNode -Force
  } catch {
    if (Test-Path -LiteralPath $DestNode) {
      Remove-Item -LiteralPath $DestNode -Force -ErrorAction SilentlyContinue
    }
    if ($null -ne $oldNode -and (Test-Path -LiteralPath $oldNode)) {
      Move-Item -LiteralPath $oldNode -Destination $DestNode -Force -ErrorAction SilentlyContinue
    }
    throw
  }
  Get-ChildItem -LiteralPath (Split-Path -Parent $DestNode) -Filter "node.exe.old.*" -ErrorAction SilentlyContinue |
    ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue }
}

Write-Info "Installing Starhive Windows Hub node into $Root"
$stateDir = Join-Path $Root "state"
$trustDir = Join-Path $stateDir "trust"
$releasesDir = Join-Path $Root "releases"
$runtimeDir = Join-Path $Root "runtime"
$launcherDir = Join-Path $Root "launcher"
$tmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("starhive-win-install-" + [guid]::NewGuid().ToString("N").Substring(0, 8))

Ensure-Dir $stateDir
Ensure-Dir $trustDir
Ensure-Dir $releasesDir
Ensure-Dir $runtimeDir
Ensure-Dir $launcherDir
Ensure-Dir $tmpDir

try {
  if ($TrustKeyPath -ne "") {
    if (-not (Test-Path -LiteralPath $TrustKeyPath)) {
      throw "Specified -TrustKeyPath does not exist: $TrustKeyPath"
    }
    Copy-Item -LiteralPath $TrustKeyPath -Destination (Join-Path $trustDir "release-signing.pub.pem") -Force
  }
  $resolvedPubKey = Join-Path $trustDir "release-signing.pub.pem"

  if ($ArtifactDir -eq "") {
    if ($Repo -notmatch '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$' -or $Repo.Contains('..')) {
      throw "Invalid -Repo format: $Repo"
    }
    if ($Version -ne "latest" -and ($Version -notmatch '^[0-9A-Za-z][0-9A-Za-z._+-]{0,127}$' -or $Version.Contains('..'))) {
      throw "Invalid -Version format: $Version"
    }
    $apiUrl = if ($Version -eq "latest") {
      "https://api.github.com/repos/$Repo/releases/latest"
    } else {
      "https://api.github.com/repos/$Repo/releases/tags/$Version"
    }
    Write-Info "Fetching GitHub Release metadata from $apiUrl"
    $headers = @{ "User-Agent" = "starhive-install-win"; "Accept" = "application/vnd.github+json" }
    $reqParams = @{ Uri = $apiUrl; Headers = $headers; UseBasicParsing = $true }
    if ($Proxy -ne "") { $reqParams["Proxy"] = $Proxy }
    $release = Invoke-RestMethod @reqParams
    $assets = $release.assets
    $tmpRootFull = [System.IO.Path]::GetFullPath($tmpDir).TrimEnd('\', '/') + [System.IO.Path]::DirectorySeparatorChar

    foreach ($asset in $assets) {
      $assetName = [string]$asset.name
      if ($assetName.Contains('..') -or $assetName.Contains('/') -or $assetName.Contains('\')) {
        continue
      }
      if (
        $assetName -match '^starhive-(broker|runtime)-[0-9A-Za-z._+-]+-win32-x64\.(tgz|manifest\.json|manifest\.sig)$' -or
        $assetName -match '^starhive-launcher-[0-9A-Za-z._+-]+-any\.(tgz|manifest\.json|manifest\.sig)$' -or
        $assetName -eq 'release-signing.pub.pem'
      ) {
        $destFile = [System.IO.Path]::GetFullPath((Join-Path $tmpDir $assetName))
        if (-not $destFile.StartsWith($tmpRootFull, [System.StringComparison]::OrdinalIgnoreCase)) {
          throw "Refusing unsafe asset destination path: $assetName"
        }
        Write-Info "Downloading $assetName..."
        Invoke-WebDownload $asset.browser_download_url $destFile
      }
    }
    $ArtifactDir = $tmpDir
  }

  if (-not (Test-Path -LiteralPath $resolvedPubKey)) {
    $bundledPub = Join-Path $ArtifactDir "release-signing.pub.pem"
    if (-not (Test-Path -LiteralPath $bundledPub)) {
      throw "Missing release-signing.pub.pem; pass -TrustKeyPath <path>"
    }
    if ($TrustKeySha256 -ne "") {
      $pubHash = (Get-FileHash -LiteralPath $bundledPub -Algorithm SHA256).Hash.ToLowerInvariant()
      if ($pubHash -ne $TrustKeySha256.Trim().ToLowerInvariant()) {
        throw "Trust key SHA-256 mismatch: expected $TrustKeySha256, got $pubHash"
      }
    } elseif (-not $TrustDownloadedKey) {
      throw "Refusing to trust unpinned downloaded release-signing.pub.pem without -TrustKeyPath, -TrustKeySha256, or explicit -TrustDownloadedKey"
    }
    Copy-Item -LiteralPath $bundledPub -Destination $resolvedPubKey -Force
  }

  $runtimeTgz = Select-LatestArtifact $ArtifactDir "starhive-runtime-*-win32-x64.tgz"
  $brokerTgz = Select-LatestArtifact $ArtifactDir "starhive-broker-*-win32-x64.tgz"
  $launcherTgz = Select-LatestArtifact $ArtifactDir "starhive-launcher-*-any.tgz"
  if (-not $runtimeTgz -or -not $brokerTgz -or -not $launcherTgz) {
    throw "Incomplete win32-x64 artifact triplet in $ArtifactDir"
  }

  # 1. 使用原生 PowerShell Get-FileHash 核验 SHA-256（若提供 -RuntimeSha256 额外钉扎 runtime 哈希）
  $runtimeActualSha = (Get-FileHash -LiteralPath $runtimeTgz.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($RuntimeSha256 -ne "" -and $runtimeActualSha -ne $RuntimeSha256.Trim().ToLowerInvariant()) {
    throw "Runtime tarball SHA-256 mismatch against pinned -RuntimeSha256"
  }
  foreach ($tgz in @($runtimeTgz, $brokerTgz, $launcherTgz)) {
    $base = $tgz.FullName.Substring(0, $tgz.FullName.Length - 4)
    $manifestObj = Get-Content -LiteralPath "$base.manifest.json" -Raw | ConvertFrom-Json
    $actualSha = (Get-FileHash -LiteralPath $tgz.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actualSha -ne $manifestObj.sha256.ToLowerInvariant()) {
      throw "SHA-256 mismatch for $($tgz.Name): expected $($manifestObj.sha256), got $actualSha"
    }
  }

  # 2. 严禁在未验签前执行刚下载的 node.exe：优先复用已信任 node；全新冷启动须传入 -RuntimeSha256 钉扎
  $existingNode = Join-Path $runtimeDir "node.exe"
  $systemNodeCmd = Get-Command node -ErrorAction SilentlyContinue
  $verifierNode = $null
  if (Test-Path -LiteralPath $existingNode) {
    $verifierNode = $existingNode
  } elseif ($null -ne $systemNodeCmd) {
    $verifierNode = $systemNodeCmd.Source
  } elseif ($RuntimeSha256 -ne "") {
    $runtimeStageBootstrap = Join-Path $tmpDir "runtime-stage"
    Invoke-TarExtract $runtimeTgz.FullName $runtimeStageBootstrap
    $verifierNode = Join-Path $runtimeStageBootstrap "node.exe"
    if (-not (Test-Path -LiteralPath $verifierNode)) { throw "runtime tarball missing node.exe" }
  } else {
    throw "No trusted local Node.js found for Ed25519 verification. Install Node.js 22+ or pass -RuntimeSha256 <expected-sha256> to pin cold-bootstrap runtime."
  }

  # 3. 严格执行 Ed25519 签名、manifest.name、manifest.platform 与 SHA-256 全链核验
  $artifacts = @(
    @{ Tgz = $runtimeTgz; Name = "@starhive/runtime"; Platform = "win32-x64" },
    @{ Tgz = $brokerTgz; Name = "@starhive/broker"; Platform = "win32-x64" },
    @{ Tgz = $launcherTgz; Name = "@starhive/launcher"; Platform = "any" }
  )
  foreach ($item in $artifacts) {
    $base = $item.Tgz.FullName.Substring(0, $item.Tgz.FullName.Length - 4)
    Verify-SignedArtifact $verifierNode $item.Tgz.FullName "$base.manifest.json" "$base.manifest.sig" $resolvedPubKey $item.Name $item.Platform
  }

  # 4. 验签全部通过后再解压与安装 runtime / launcher / broker
  $runtimeStage = Join-Path $tmpDir "runtime-stage"
  $stageNode = Join-Path $runtimeStage "node.exe"
  if (-not (Test-Path -LiteralPath $stageNode)) {
    Invoke-TarExtract $runtimeTgz.FullName $runtimeStage
    if (-not (Test-Path -LiteralPath $stageNode)) { throw "runtime tarball missing node.exe" }
  }
  $nodeExe = Join-Path $runtimeDir "node.exe"
  Install-RuntimeNode $stageNode $nodeExe

  $launcherStage = Join-Path $Root (".launcher.stage-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
  $oldLauncherDir = $null
  try {
    Invoke-TarExtract $launcherTgz.FullName $launcherStage
    if (Test-Path -LiteralPath $launcherDir) {
      $oldLauncherDir = Join-Path $Root (".launcher.old-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
      Move-Item -LiteralPath $launcherDir -Destination $oldLauncherDir -Force
    }
    Move-Item -LiteralPath $launcherStage -Destination $launcherDir -Force
  } catch {
    if (Test-Path -LiteralPath $launcherStage) {
      Remove-Item -LiteralPath $launcherStage -Recurse -Force -ErrorAction SilentlyContinue
    }
    if ($null -ne $oldLauncherDir -and (Test-Path -LiteralPath $oldLauncherDir) -and -not (Test-Path -LiteralPath $launcherDir)) {
      Move-Item -LiteralPath $oldLauncherDir -Destination $launcherDir -Force -ErrorAction SilentlyContinue
    }
    throw
  }
  Get-ChildItem -LiteralPath $Root -Filter ".launcher.old-*" -Directory -ErrorAction SilentlyContinue |
    ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue }
  $launcherEntry = Join-Path $launcherDir "launcher.mjs"

  $brokerManifestPath = $brokerTgz.FullName.Substring(0, $brokerTgz.FullName.Length - 4) + ".manifest.json"
  $brokerManifest = Get-Content -LiteralPath $brokerManifestPath -Raw | ConvertFrom-Json
  $verDirName = "$($brokerManifest.version)"
  if ($verDirName -notmatch '^[0-9A-Za-z][0-9A-Za-z._+-]{0,127}$' -or $verDirName.Contains('..')) {
    throw "Invalid broker manifest version: $verDirName"
  }
  $targetReleaseDir = Join-Path $releasesDir $verDirName
  $brokerStageDir = Join-Path $releasesDir (".staging-$verDirName-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
  $oldReleaseDir = $null
  try {
    Invoke-TarExtract $brokerTgz.FullName $brokerStageDir
    Copy-Item -LiteralPath $brokerManifestPath -Destination (Join-Path $brokerStageDir "manifest.json") -Force
    if (Test-Path -LiteralPath $targetReleaseDir) {
      $oldReleaseDir = Join-Path $releasesDir (".old-$verDirName-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
      Move-Item -LiteralPath $targetReleaseDir -Destination $oldReleaseDir -Force
    }
    Move-Item -LiteralPath $brokerStageDir -Destination $targetReleaseDir -Force
  } catch {
    if (Test-Path -LiteralPath $brokerStageDir) {
      Remove-Item -LiteralPath $brokerStageDir -Recurse -Force -ErrorAction SilentlyContinue
    }
    if ($null -ne $oldReleaseDir -and (Test-Path -LiteralPath $oldReleaseDir) -and -not (Test-Path -LiteralPath $targetReleaseDir)) {
      Move-Item -LiteralPath $oldReleaseDir -Destination $targetReleaseDir -Force -ErrorAction SilentlyContinue
    }
    throw
  }
  Get-ChildItem -LiteralPath $releasesDir -Filter ".old-*" -Directory -ErrorAction SilentlyContinue |
    ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue }

  # 5. 将受信发布公钥落盘到 state\trust.json，打通后续 OTA 自更新信任链
  & $nodeExe (Join-Path $targetReleaseDir "main.mjs") trust add $resolvedPubKey --root $Root
  if ($LASTEXITCODE -ne 0) {
    throw "Failed to register release signing public key into state/trust.json (exit $LASTEXITCODE)"
  }

  $ptyTaskName = "StarhivePtyHost"
  $brokerTaskName = "StarhiveBroker"

  # 切链与覆写 update-txn.json 前先停止运行中的 StarhiveBroker，避免旧 launcher 竞态回写事务或启动旧版本
  if (-not $NoStart) {
    $existingBrokerTask = Get-ScheduledTask -TaskName $brokerTaskName -ErrorAction SilentlyContinue
    if ($null -ne $existingBrokerTask -and $existingBrokerTask.State -eq "Running") {
      Stop-ScheduledTask -TaskName $brokerTaskName
      $stopDeadline = (Get-Date).AddSeconds(15)
      while ((Get-ScheduledTask -TaskName $brokerTaskName).State -eq "Running") {
        if ((Get-Date) -ge $stopDeadline) {
          Write-Warn "Timed out after 15s waiting for '$brokerTaskName' to stop before switching current."
          break
        }
        Start-Sleep -Milliseconds 300
      }
    }
  }

  $currentPointerFile = Join-Path $stateDir "current-release.txt"
  $previousReleaseRef = ""
  if (Test-Path -LiteralPath $currentPointerFile) {
    $previousReleaseRef = (Get-Content -LiteralPath $currentPointerFile -Raw -ErrorAction SilentlyContinue).Trim()
  }

  $targetReleaseRef = "releases/$verDirName"
  Switch-NtfsJunction (Join-Path $Root "current") $targetReleaseDir
  Write-Utf8NoBom $currentPointerFile "$targetReleaseRef`n"
  Sync-CommittedUpdateTxn -StateDir $stateDir -PreviousRef $previousReleaseRef -TargetRef $targetReleaseRef -Version $verDirName

  # 6. 幂等注册两个当前用户登录自启计划任务（无需管理员权限，继承用户环境变量与 Agent 登录态）
  # OpenSSH 登录 Microsoft 账号场景下 $env:USERDOMAIN 可能为 WORKGROUP 导致 0x80070534，优先使用 WindowsIdentity 解析。
  $userId = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
  if ([string]::IsNullOrWhiteSpace($userId)) {
    $userId = if ($env:USERDOMAIN) { "$($env:USERDOMAIN)\$($env:USERNAME)" } else { $env:USERNAME }
  }
  $principal = New-ScheduledTaskPrincipal -UserId $userId -LogonType Interactive -RunLevel Limited
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $userId
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)

  $wscriptExe = if ($env:SystemRoot) { Join-Path $env:SystemRoot "System32\wscript.exe" } else { "wscript.exe" }
  if (-not (Test-Path -LiteralPath $wscriptExe)) {
    $wscriptExe = "wscript.exe"
  }

  $ptyEntry = Join-Path (Join-Path $Root "current") "main.mjs"
  $ptyVbs = Join-Path $stateDir "starhive-pty-host.vbs"
  $ptyLog = Join-Path $stateDir "pty-host.log"
  Write-HiddenLaunchVbs -Path $ptyVbs -ExePath $nodeExe -Arguments "`"$ptyEntry`" pty-host --root `"$Root`"" -WorkingDirectory $Root -LogPath $ptyLog
  $ptyAction = New-ScheduledTaskAction -Execute $wscriptExe -Argument "//B //Nologo `"$ptyVbs`"" -WorkingDirectory $Root
  Register-ScheduledTask -TaskName $ptyTaskName -Action $ptyAction -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null

  $brokerActionArgs = "`"$launcherEntry`" --root `"$Root`" -- run --zero-hub"
  $brokerVbs = Join-Path $stateDir "starhive-broker.vbs"
  $brokerLog = Join-Path $stateDir "broker-task.log"
  Write-HiddenLaunchVbs -Path $brokerVbs -ExePath $nodeExe -Arguments $brokerActionArgs -WorkingDirectory $Root -LogPath $brokerLog
  $brokerAction = New-ScheduledTaskAction -Execute $wscriptExe -Argument "//B //Nologo `"$brokerVbs`"" -WorkingDirectory $Root
  Register-ScheduledTask -TaskName $brokerTaskName -Action $brokerAction -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null

  Write-Info "Registered hidden per-user Scheduled Tasks '$ptyTaskName' & '$brokerTaskName' (current -> $targetReleaseRef)"
  if (-not $NoStart) {
    if ((Get-ScheduledTask -TaskName $ptyTaskName).State -ne "Running") {
      Start-ScheduledTask -TaskName $ptyTaskName
    }
    Start-ScheduledTask -TaskName $brokerTaskName
    Write-Info "Started Starhive Windows Hub node (existing pty-host sessions preserved)."
  }
  Check-TailscaleVersionCompatibility
} finally {
  if (Test-Path -LiteralPath $tmpDir) {
    Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}
