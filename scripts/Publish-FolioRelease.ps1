<#
.SYNOPSIS
  Dual-signed (Ed25519 + FIPS 204 ML-DSA-65) Cloudflare R2 self-update publisher for Folio (iOS & Windows).
.DESCRIPTION
  Uploads verified unsigned iOS .ipa or Windows desktop release artifacts + dual-signed latest.json
  to the private R2 bucket (served via authenticated <FOLIO_PUBLIC_URL>/api/v1/updates/*).
  Enforces monotonic build numbers, refuses same-build hash swaps, reads back & verifies dual signatures + SHA-256,
  and retains strictly at most 2 versions per platform.

  Required environment variables or parameters:
    -AccountId / CLOUDFLARE_ACCOUNT_ID          Cloudflare account ID (required unless -SelfTestOffline)
    -SecretsDir / FOLIO_UPDATE_SECRETS_DIR      Directory containing update-ed25519.{key,pub} & update-mldsa65.{key,pub}
    CLOUDFLARE_API_TOKEN                        Cloudflare R2 API token (required unless -SelfTestOffline)
  Optional:
    -PublicUrl / FOLIO_PUBLIC_URL               Public HTTPS base URL of your Folio instance (informational)
    -BundleId / FOLIO_BUNDLE_ID                 Expected app bundle identifier (auto-read from IPA or tauri.conf.json when omitted)
    -OpenSslPath / OPENSSL_PATH                 Explicit path to OpenSSL 3.5+ executable (defaults to `openssl` on PATH)
#>
param(
  [ValidateSet('ios', 'windows')]
  [string]$Platform = 'ios',
  [string]$PackagePath = '',
  [string]$VersionName = '',
  [int]$Build = 0,
  [string]$Commit = '',
  [string]$Notes = '',
  [string]$AccountId = $env:CLOUDFLARE_ACCOUNT_ID,
  [string]$Bucket = 'folio-releases',
  [string]$SecretsDir = $env:FOLIO_UPDATE_SECRETS_DIR,
  [string]$PublicUrl = $env:FOLIO_PUBLIC_URL,
  [string]$BundleId = $env:FOLIO_BUNDLE_ID,
  [string]$OpenSslPath = $env:OPENSSL_PATH,
  [ValidateRange(1, 2)]
  [int]$KeepVersions = 2,
  [switch]$VerifyOnly,
  [switch]$SelfTestOffline
)

$ErrorActionPreference = 'Stop'

# Ensure TLS 1.2 + 1.3 in Windows PowerShell 5.1
$tlsProtocols = [Net.SecurityProtocolType]::Tls12
if ([Enum]::GetNames([Net.SecurityProtocolType]) -contains 'Tls13') {
  $tlsProtocols = $tlsProtocols -bor [Net.SecurityProtocolType]::Tls13
} else {
  try { $tlsProtocols = $tlsProtocols -bor [Net.SecurityProtocolType]12288 } catch {}
}
[Net.ServicePointManager]::SecurityProtocol = $tlsProtocols

function Resolve-OpenSsl([string]$Preferred) {
  if (-not [string]::IsNullOrWhiteSpace($Preferred)) {
    if (Test-Path -LiteralPath $Preferred) { return $Preferred }
    throw "指定的 OpenSSL 可执行文件不存在：$Preferred"
  }
  foreach ($candidate in @('openssl', 'openssl.exe')) {
    $cmd = Get-Command $candidate -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source) { return $cmd.Source }
  }
  if ($env:ProgramFiles) {
    $gitOpenSsl = Join-Path $env:ProgramFiles 'Git\usr\bin\openssl.exe'
    if (Test-Path -LiteralPath $gitOpenSsl) { return $gitOpenSsl }
  }
  throw '找不到 OpenSSL 可执行文件：请确保 openssl 在 PATH 中，或通过 -OpenSslPath / OPENSSL_PATH 指定。'
}

function Assert-Sha256([string]$Value) {
  if ([string]::IsNullOrWhiteSpace($Value) -or $Value.Trim() -notmatch '^[0-9a-fA-F]{64}$') {
    throw '无效的 SHA-256 摘要（必须为 64 位十六进制）'
  }
}

function Assert-Commit([string]$Value) {
  if ([string]::IsNullOrWhiteSpace($Value) -or $Value.Trim() -notmatch '^[0-9a-fA-F]{40}$') {
    throw "无效的 Git 提交哈希（必须为 40 位十六进制）：$Value"
  }
}

function Get-CanonicalPayload(
  [string]$Plat,
  [string]$Ver,
  [int]$BuildNum,
  [string]$Sha256,
  [long]$SizeBytes,
  [string]$CommitSha
) {
  if ($Plat -notin @('ios', 'windows')) { throw "不支持的平台：$Plat" }
  if ([string]::IsNullOrWhiteSpace($Ver) -or $Ver.Trim() -notmatch '^[0-9]+(?:\.[0-9]+)*$') {
    throw "版本号格式无效：$Ver"
  }
  if ($BuildNum -le 0) { throw "构建号必须大于 0：$BuildNum" }
  Assert-Sha256 $Sha256
  Assert-Commit $CommitSha
  if ($SizeBytes -le 0) { throw "文件大小必须大于 0：$SizeBytes" }
  return ("folio-update-v1`n{0}`n{1}`n{2}`n{3}`n{4}`n{5}" -f `
    $Plat, $Ver.Trim(), $BuildNum, $Sha256.Trim().ToLowerInvariant(), $SizeBytes, $CommitSha.Trim().ToLowerInvariant())
}

function New-DualSignatures([string]$OpenSsl, [string]$Payload, [string]$EdKey, [string]$MlKey) {
  if (-not (Test-Path -LiteralPath $EdKey)) { throw "缺少 Ed25519 私钥：$EdKey" }
  if (-not (Test-Path -LiteralPath $MlKey)) { throw "缺少 ML-DSA-65 私钥：$MlKey" }

  $tag = [guid]::NewGuid().ToString('N').Substring(0, 10)
  $tmpMsg = Join-Path $env:TEMP "folio-sign-$tag.msg"
  $tmpEd = Join-Path $env:TEMP "folio-sign-$tag.ed25519.sig"
  $tmpMl = Join-Path $env:TEMP "folio-sign-$tag.mldsa65.sig"
  try {
    [System.IO.File]::WriteAllText($tmpMsg, $Payload, (New-Object System.Text.UTF8Encoding($false)))
    $edErr = & $OpenSsl pkeyutl -sign -inkey $EdKey -rawin -in $tmpMsg -out $tmpEd 2>&1
    if ($LASTEXITCODE -ne 0) { throw "Ed25519 签发失败：$edErr" }
    $edBytes = [System.IO.File]::ReadAllBytes($tmpEd)
    if ($edBytes.Length -ne 64) { throw "Ed25519 签名长度异常：$($edBytes.Length)" }

    $mlErr = & $OpenSsl pkeyutl -sign -inkey $MlKey -rawin -in $tmpMsg -out $tmpMl 2>&1
    if ($LASTEXITCODE -ne 0) { throw "ML-DSA-65 签发失败：$mlErr" }
    $mlBytes = [System.IO.File]::ReadAllBytes($tmpMl)
    if ($mlBytes.Length -ne 3309) { throw "ML-DSA-65 签名长度异常：$($mlBytes.Length)" }

    return [pscustomobject]@{
      SignatureEd25519 = [Convert]::ToBase64String($edBytes)
      SignatureMldsa65 = [Convert]::ToBase64String($mlBytes)
    }
  } finally {
    Remove-Item -LiteralPath $tmpMsg, $tmpEd, $tmpMl -Force -ErrorAction SilentlyContinue
  }
}

function Test-DualSignatures([string]$OpenSsl, [object]$Manifest, [string]$EdPub, [string]$MlPub) {
  if (-not (Test-Path -LiteralPath $EdPub)) { throw "缺少 Ed25519 公钥：$EdPub" }
  if (-not (Test-Path -LiteralPath $MlPub)) { throw "缺少 ML-DSA-65 公钥：$MlPub" }
  if ($null -eq $Manifest) { throw '更新清单为空' }

  $payload = Get-CanonicalPayload `
    -Plat ([string]$Manifest.platform) `
    -Ver ([string]$Manifest.versionName) `
    -BuildNum ([int]$Manifest.build) `
    -Sha256 ([string]$Manifest.sha256) `
    -SizeBytes ([long]$Manifest.sizeBytes) `
    -CommitSha ([string]$Manifest.commit)

  $edBytes = [Convert]::FromBase64String(([string]$Manifest.signatureEd25519).Trim())
  if ($edBytes.Length -ne 64) { throw "signatureEd25519 长度异常：$($edBytes.Length)" }
  $mlBytes = [Convert]::FromBase64String(([string]$Manifest.signatureMldsa65).Trim())
  if ($mlBytes.Length -ne 3309) { throw "signatureMldsa65 长度异常：$($mlBytes.Length)" }

  $tag = [guid]::NewGuid().ToString('N').Substring(0, 10)
  $tmpMsg = Join-Path $env:TEMP "folio-verify-$tag.msg"
  $tmpEd = Join-Path $env:TEMP "folio-verify-$tag.ed25519.sig"
  $tmpMl = Join-Path $env:TEMP "folio-verify-$tag.mldsa65.sig"
  try {
    [System.IO.File]::WriteAllText($tmpMsg, $payload, (New-Object System.Text.UTF8Encoding($false)))
    [System.IO.File]::WriteAllBytes($tmpEd, $edBytes)
    [System.IO.File]::WriteAllBytes($tmpMl, $mlBytes)

    $edOut = & $OpenSsl pkeyutl -verify -pubin -inkey $EdPub -rawin -in $tmpMsg -sigfile $tmpEd 2>&1
    if ($LASTEXITCODE -ne 0) { throw "Ed25519 验签失败：$edOut" }
    $mlOut = & $OpenSsl pkeyutl -verify -pubin -inkey $MlPub -rawin -in $tmpMsg -sigfile $tmpMl 2>&1
    if ($LASTEXITCODE -ne 0) { throw "ML-DSA-65 验签失败：$mlOut" }
  } finally {
    Remove-Item -LiteralPath $tmpMsg, $tmpEd, $tmpMl -Force -ErrorAction SilentlyContinue
  }
}

function Get-FileSha256Hex([string]$Path) {
  return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Get-BytesSha256Hex([byte[]]$Bytes) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    return ([BitConverter]::ToString($sha.ComputeHash($Bytes))).Replace('-', '').ToLowerInvariant()
  } finally { $sha.Dispose() }
}

function Get-CfApiToken {
  if ($env:CLOUDFLARE_API_TOKEN) { return $env:CLOUDFLARE_API_TOKEN.Trim() }
  if ($env:CLOUDFLARE_ACCOUNT_API_TOKEN) { return $env:CLOUDFLARE_ACCOUNT_API_TOKEN.Trim() }
  throw '缺少 Cloudflare API 令牌：请设置环境变量 CLOUDFLARE_API_TOKEN（或 CLOUDFLARE_ACCOUNT_API_TOKEN）。'
}

function Resolve-DesktopBundleId([string]$ExplicitBundleId) {
  if (-not [string]::IsNullOrWhiteSpace($ExplicitBundleId)) { return $ExplicitBundleId.Trim() }
  $tauriConf = Join-Path (Split-Path -Parent $PSScriptRoot) 'apps\desktop\src-tauri\tauri.conf.json'
  if (Test-Path -LiteralPath $tauriConf) {
    $parsed = Get-Content -LiteralPath $tauriConf -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($parsed -and -not [string]::IsNullOrWhiteSpace([string]$parsed.identifier)) {
      return ([string]$parsed.identifier).Trim()
    }
  }
  throw '缺少桌面端 Bundle ID：请通过 -BundleId 或环境变量 FOLIO_BUNDLE_ID 指定。'
}

function Invoke-R2Get([string]$Acct, [string]$Bkt, [string]$Key, [string]$Token) {
  $uri = "https://api.cloudflare.com/client/v4/accounts/$Acct/r2/buckets/$Bkt/objects/$Key"
  $req = [System.Net.HttpWebRequest]::Create($uri)
  $req.Method = 'GET'
  $req.Headers.Add('Authorization', "Bearer $Token")
  $req.Timeout = 120000
  try {
    $resp = $req.GetResponse()
    try {
      $ms = New-Object System.IO.MemoryStream
      $resp.GetResponseStream().CopyTo($ms)
      return [pscustomobject]@{ StatusCode = [int]$resp.StatusCode; Bytes = $ms.ToArray() }
    } finally { $resp.Dispose() }
  } catch [System.Net.WebException] {
    if ($_.Exception.Response) {
      $code = [int]$_.Exception.Response.StatusCode
      if ($code -eq 404) { return [pscustomobject]@{ StatusCode = 404; Bytes = $null } }
      throw "R2 GET $Key 失败（HTTP $code）"
    }
    throw
  }
}

function Invoke-R2Put([string]$Acct, [string]$Bkt, [string]$Key, [byte[]]$Bytes, [string]$ContentType, [string]$Token) {
  $uri = "https://api.cloudflare.com/client/v4/accounts/$Acct/r2/buckets/$Bkt/objects/$Key"
  $req = [System.Net.HttpWebRequest]::Create($uri)
  $req.Method = 'PUT'
  $req.Headers.Add('Authorization', "Bearer $Token")
  $req.ContentType = $ContentType
  $req.ContentLength = $Bytes.Length
  $req.Timeout = 300000
  $stream = $req.GetRequestStream()
  try {
    $stream.Write($Bytes, 0, $Bytes.Length)
  } finally { $stream.Dispose() }
  $resp = $req.GetResponse()
  try {
    $code = [int]$resp.StatusCode
    if ($code -lt 200 -or $code -ge 300) { throw "R2 PUT $Key 失败（HTTP $code）" }
  } finally { $resp.Dispose() }
}

function Invoke-R2Delete([string]$Acct, [string]$Bkt, [string]$Key, [string]$Token) {
  $uri = "https://api.cloudflare.com/client/v4/accounts/$Acct/r2/buckets/$Bkt/objects/$Key"
  $req = [System.Net.HttpWebRequest]::Create($uri)
  $req.Method = 'DELETE'
  $req.Headers.Add('Authorization', "Bearer $Token")
  $req.Timeout = 60000
  $resp = $req.GetResponse()
  $resp.Dispose()
}

function Get-R2Objects([string]$Acct, [string]$Bkt, [string]$Prefix, [string]$Token) {
  $escaped = [Uri]::EscapeDataString($Prefix)
  $uri = "https://api.cloudflare.com/client/v4/accounts/$Acct/r2/buckets/$Bkt/objects?prefix=$escaped&per_page=100"
  $res = Invoke-RestMethod -Method Get -Uri $uri -Headers @{ Authorization = "Bearer $Token" } -TimeoutSec 60
  if (-not $res.success) { throw "列举 R2 对象失败：$($res | ConvertTo-Json -Compress)" }
  return @($res.result)
}

function Inspect-FolioIpa([string]$IpaFile, [string]$ExpectedBundleId) {
  $pyCode = @'
import json, plistlib, sys, zipfile
path = sys.argv[1]
expected = sys.argv[2].strip() if len(sys.argv) > 2 else ''
with zipfile.ZipFile(path, 'r') as z:
    names = z.namelist()
    if len(names) != len(set(names)):
        raise SystemExit('duplicate zip entries')
    for n in names:
        if '_CodeSignature/' in n or n.endswith('/embedded.mobileprovision') or n == 'embedded.mobileprovision':
            raise SystemExit(f'unexpected signing artifact: {n}')
    root = 'Payload/Folio.app'
    app = plistlib.loads(z.read(f'{root}/Info.plist'))
    widget = plistlib.loads(z.read(f'{root}/PlugIns/FolioWidget.appex/Info.plist'))
    share = plistlib.loads(z.read(f'{root}/PlugIns/FolioShare.appex/Info.plist'))
    for req in [f'{root}/Assets.car', f'{root}/PrivacyInfo.xcprivacy']:
        if z.getinfo(req).file_size <= 0:
            raise SystemExit(f'missing/empty required resource: {req}')
    app_id = str(app.get('CFBundleIdentifier', '')).strip()
    if not app_id:
        raise SystemExit('missing app CFBundleIdentifier')
    if expected and app_id != expected:
        raise SystemExit(f"unexpected app bundle id: {app_id} (expected {expected})")
    if widget.get('CFBundleIdentifier') != f'{app_id}.widget':
        raise SystemExit(f"unexpected widget bundle id: {widget.get('CFBundleIdentifier')}")
    if share.get('CFBundleIdentifier') != f'{app_id}.share':
        raise SystemExit(f"unexpected share bundle id: {share.get('CFBundleIdentifier')}")
    if not (app.get('CFBundleVersion') == widget.get('CFBundleVersion') == share.get('CFBundleVersion')):
        raise SystemExit('build number mismatch across app/widget/share')
    print(json.dumps({
        'bundleId': app_id,
        'versionName': str(app['CFBundleShortVersionString']),
        'build': int(app['CFBundleVersion']),
        'commit': str(app.get('FolioGitCommit', '')),
        'entries': len(names),
    }))
'@
  $tmpPy = Join-Path $env:TEMP ("folio-inspect-" + [guid]::NewGuid().ToString('N').Substring(0, 8) + ".py")
  try {
    [System.IO.File]::WriteAllText($tmpPy, $pyCode, (New-Object System.Text.UTF8Encoding($false)))
    $out = & python $tmpPy $IpaFile ($ExpectedBundleId) 2>&1
    if ($LASTEXITCODE -ne 0) { throw "IPA 结构核验失败：$out" }
    return ($out | ConvertFrom-Json)
  } finally {
    Remove-Item -LiteralPath $tmpPy -Force -ErrorAction SilentlyContinue
  }
}

if ([string]::IsNullOrWhiteSpace($SecretsDir)) {
  throw '缺少签名密钥目录：请通过 -SecretsDir 或环境变量 FOLIO_UPDATE_SECRETS_DIR 指定。'
}

$openSsl = Resolve-OpenSsl $OpenSslPath
$edKey = Join-Path $SecretsDir 'update-ed25519.key'
$edPub = Join-Path $SecretsDir 'update-ed25519.pub'
$mlKey = Join-Path $SecretsDir 'update-mldsa65.key'
$mlPub = Join-Path $SecretsDir 'update-mldsa65.pub'

if ($SelfTestOffline) {
  $sampleSha = 'a' * 64
  $sampleCommit = '1' * 40
  $sampleBundleId = if (-not [string]::IsNullOrWhiteSpace($BundleId)) { $BundleId.Trim() } else { 'com.example.folio' }
  $payload = Get-CanonicalPayload -Plat 'ios' -Ver '1.0.0' -BuildNum 99 -Sha256 $sampleSha -SizeBytes 123456 -CommitSha $sampleCommit
  $sigs = New-DualSignatures -OpenSsl $openSsl -Payload $payload -EdKey $edKey -MlKey $mlKey
  $manifest = [pscustomobject]@{
    schemaVersion = 1
    platform = 'ios'
    bundleId = $sampleBundleId
    versionName = '1.0.0'
    build = 99
    commit = $sampleCommit
    publishedAt = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
    notes = 'offline selftest'
    packagePath = '/api/v1/updates/ios/packages/folio-ios-v1.0.0-b99.ipa'
    sha256 = $sampleSha
    sizeBytes = 123456
    signatureEd25519 = $sigs.SignatureEd25519
    signatureMldsa65 = $sigs.SignatureMldsa65
  }
  Test-DualSignatures -OpenSsl $openSsl -Manifest $manifest -EdPub $edPub -MlPub $mlPub

  # Tamper test: mutating sha256 MUST fail verification
  $tampered = $manifest | ConvertTo-Json -Depth 5 | ConvertFrom-Json
  $tampered.sha256 = 'b' * 64
  $tamperRejected = $false
  try {
    Test-DualSignatures -OpenSsl $openSsl -Manifest $tampered -EdPub $edPub -MlPub $mlPub
  } catch {
    $tamperRejected = $true
  }
  if (-not $tamperRejected) { throw '防篡改自检失败：篡改后的清单居然通过验签！' }
  Write-Output 'SELFTEST_OK: Ed25519 (64B) + ML-DSA-65 (3309B) dual-sign, verify, and tamper-rejection passed.'
  exit 0
}

if ([string]::IsNullOrWhiteSpace($AccountId)) {
  throw '缺少 Cloudflare Account ID：请通过 -AccountId 或环境变量 CLOUDFLARE_ACCOUNT_ID 指定。'
}

$cfToken = Get-CfApiToken
$manifestKey = "$Platform/latest.json"

if ($VerifyOnly) {
  $res = Invoke-R2Get -Acct $AccountId -Bkt $Bucket -Key $manifestKey -Token $cfToken
  if ($res.StatusCode -eq 404) {
    Write-Output "R2 $Bucket/$manifestKey 尚未发布任何版本。"
    exit 0
  }
  $manifestText = [System.Text.Encoding]::UTF8.GetString($res.Bytes)
  $manifest = $manifestText | ConvertFrom-Json
  Test-DualSignatures -OpenSsl $openSsl -Manifest $manifest -EdPub $edPub -MlPub $mlPub
  $pkgRel = ([string]$manifest.packagePath) -replace "^/api/v1/updates/$Platform/", "$Platform/"
  $pkgRes = Invoke-R2Get -Acct $AccountId -Bkt $Bucket -Key $pkgRel -Token $cfToken
  if ($pkgRes.StatusCode -ne 200) { throw "R2 缺少对应安装包：$pkgRel" }
  $actualSha = Get-BytesSha256Hex $pkgRes.Bytes
  if ($pkgRes.Bytes.Length -ne [long]$manifest.sizeBytes) {
    throw "R2 安装包字节数不符：实际 $($pkgRes.Bytes.Length)，清单 $($manifest.sizeBytes)"
  }
  if ($actualSha -ne ([string]$manifest.sha256).ToLowerInvariant()) {
    throw "R2 安装包 SHA-256 不符：实际 $actualSha，清单 $($manifest.sha256)"
  }
  Write-Output ("VERIFY_OK: {0} v{1} build {2} ({3} bytes, sha256={4}, commit={5})" -f `
    $Platform, $manifest.versionName, $manifest.build, $manifest.sizeBytes, $actualSha, $manifest.commit)
  exit 0
}

if ([string]::IsNullOrWhiteSpace($PackagePath) -or -not (Test-Path -LiteralPath $PackagePath)) {
  throw "找不到要发布的安装包：$PackagePath"
}

$resolvedPkg = (Resolve-Path -LiteralPath $PackagePath).Path
$pkgItem = Get-Item -LiteralPath $resolvedPkg
$sizeBytes = [long]$pkgItem.Length
$sha256 = Get-FileSha256Hex $resolvedPkg

if ($Platform -eq 'ios') {
  $ipaInfo = Inspect-FolioIpa -IpaFile $resolvedPkg -ExpectedBundleId $BundleId
  $resolvedBundleId = $ipaInfo.bundleId
  $VersionName = $ipaInfo.versionName
  $Build = [int]$ipaInfo.build
  if ([string]::IsNullOrWhiteSpace($Commit)) { $Commit = $ipaInfo.commit }
  if ($ipaInfo.commit -and $Commit -and ($ipaInfo.commit.ToLowerInvariant() -ne $Commit.ToLowerInvariant())) {
    throw "参数 Commit ($Commit) 与 IPA 内 FolioGitCommit ($($ipaInfo.commit)) 不一致"
  }
  $ext = 'ipa'
} else {
  $resolvedBundleId = Resolve-DesktopBundleId $BundleId
  $ext = $pkgItem.Extension.TrimStart('.').ToLowerInvariant()
  if ($ext -notin @('exe', 'msi', 'zip')) { throw "Windows 安装包扩展名仅支持 exe/msi/zip：$ext" }
  if ([string]::IsNullOrWhiteSpace($VersionName) -or $Build -le 0) {
    throw '发布 Windows 安装包时须提供 -VersionName 和 -Build'
  }
}

Assert-Commit $Commit
$commitLower = $Commit.Trim().ToLowerInvariant()
$pkgFileName = "folio-$Platform-v$VersionName-b$Build.$ext"
$pkgObjectKey = "$Platform/packages/$pkgFileName"
$packagePath = "/api/v1/updates/$Platform/packages/$pkgFileName"

# Check existing manifest on R2: verify dual signatures, prevent build downgrade or same-build hash swap
$existingRes = Invoke-R2Get -Acct $AccountId -Bkt $Bucket -Key $manifestKey -Token $cfToken
$existingManifest = $null
if ($existingRes.StatusCode -eq 200) {
  $existingManifest = ([System.Text.Encoding]::UTF8.GetString($existingRes.Bytes)) | ConvertFrom-Json
  Test-DualSignatures -OpenSsl $openSsl -Manifest $existingManifest -EdPub $edPub -MlPub $mlPub
  if ([int]$existingManifest.build -gt $Build) {
    throw "拒绝回退构建号：线上已是 build $($existingManifest.build)，本次为 build $Build"
  }
  if ([int]$existingManifest.build -eq $Build -and ([string]$existingManifest.sha256).ToLowerInvariant() -ne $sha256) {
    throw "拒绝同构建号换包：build $Build 线上 SHA-256 为 $($existingManifest.sha256)，本次为 $sha256"
  }
}

$canonical = Get-CanonicalPayload -Plat $Platform -Ver $VersionName -BuildNum $Build -Sha256 $sha256 -SizeBytes $sizeBytes -CommitSha $commitLower
$sigs = New-DualSignatures -OpenSsl $openSsl -Payload $canonical -EdKey $edKey -MlKey $mlKey

$manifestObj = [ordered]@{
  schemaVersion = 1
  platform = $Platform
  bundleId = $resolvedBundleId
  versionName = $VersionName
  build = $Build
  commit = $commitLower
  publishedAt = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
  notes = $Notes
  packagePath = $packagePath
  sha256 = $sha256
  sizeBytes = $sizeBytes
  signatureEd25519 = $sigs.SignatureEd25519
  signatureMldsa65 = $sigs.SignatureMldsa65
}
Test-DualSignatures -OpenSsl $openSsl -Manifest $manifestObj -EdPub $edPub -MlPub $mlPub

# 1. Upload package first and verify read-back SHA-256
$pkgBytes = [System.IO.File]::ReadAllBytes($resolvedPkg)
Invoke-R2Put -Acct $AccountId -Bkt $Bucket -Key $pkgObjectKey -Bytes $pkgBytes -ContentType 'application/octet-stream' -Token $cfToken
$readBackPkg = Invoke-R2Get -Acct $AccountId -Bkt $Bucket -Key $pkgObjectKey -Token $cfToken
if ($readBackPkg.StatusCode -ne 200 -or $readBackPkg.Bytes.Length -ne $sizeBytes -or (Get-BytesSha256Hex $readBackPkg.Bytes) -ne $sha256) {
  throw '上传后回读安装包大小或 SHA-256 校验失败，已中止更新 latest.json'
}

# 2. Upload signed latest.json and verify read-back dual signatures
$manifestJson = ($manifestObj | ConvertTo-Json -Depth 6) + "`n"
$manifestBytes = (New-Object System.Text.UTF8Encoding($false)).GetBytes($manifestJson)
Invoke-R2Put -Acct $AccountId -Bkt $Bucket -Key $manifestKey -Bytes $manifestBytes -ContentType 'application/json; charset=utf-8' -Token $cfToken
$readBackMan = Invoke-R2Get -Acct $AccountId -Bkt $Bucket -Key $manifestKey -Token $cfToken
if ($readBackMan.StatusCode -ne 200) { throw '回读 latest.json 失败' }
$parsedBack = ([System.Text.Encoding]::UTF8.GetString($readBackMan.Bytes)) | ConvertFrom-Json
Test-DualSignatures -OpenSsl $openSsl -Manifest $parsedBack -EdPub $edPub -MlPub $mlPub

# 3. Prune older packages strictly beyond KeepVersions (never deleting current or newer build)
$objects = Get-R2Objects -Acct $AccountId -Bkt $Bucket -Prefix "$Platform/packages/" -Token $cfToken
$parsedPkgs = @()
foreach ($o in $objects) {
  $k = [string]$o.key
  if ($k -match "^$Platform/packages/folio-$Platform-v[0-9]+(?:\.[0-9]+)*-b([1-9][0-9]*)\.(ipa|exe|msi|zip)$") {
    $parsedPkgs += [pscustomobject]@{ Key = $k; Build = [int]$Matches[1] }
  }
}
$sorted = $parsedPkgs | Sort-Object -Property Build -Descending
$toDelete = @($sorted | Select-Object -Skip $KeepVersions | Where-Object { $_.Key -ne $pkgObjectKey -and $_.Build -lt $Build })
foreach ($del in $toDelete) {
  Invoke-R2Delete -Acct $AccountId -Bkt $Bucket -Key $del.Key -Token $cfToken
  Write-Output ("PRUNED_OLD: " + $del.Key)
}

$endpointNote = if (-not [string]::IsNullOrWhiteSpace($PublicUrl)) { " ($($PublicUrl.TrimEnd('/'))$packagePath)" } else { '' }
Write-Output ("PUBLISHED_OK: {0} v{1} build {2} -> r2://{3}/{4}{5} ({6} bytes, sha256={7})" -f `
  $Platform, $VersionName, $Build, $Bucket, $pkgObjectKey, $endpointNote, $sizeBytes, $sha256)
