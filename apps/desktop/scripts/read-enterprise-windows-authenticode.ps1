$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
$moduleRoot = [System.IO.Path]::Combine($env:SystemRoot, "System32", "WindowsPowerShell", "v1.0", "Modules")
foreach ($moduleName in @("Microsoft.PowerShell.Management", "Microsoft.PowerShell.Security", "Microsoft.PowerShell.Utility")) {
  $moduleManifest = [System.IO.Path]::Combine($moduleRoot, $moduleName, "${moduleName}.psd1")
  Microsoft.PowerShell.Core\Import-Module -Name $moduleManifest -Force -ErrorAction Stop
}
$PSModuleAutoLoadingPreference = "None"
$utf8WithoutBom = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = $utf8WithoutBom
$OutputEncoding = $utf8WithoutBom

function Test-CertificateEku {
  param(
    [Parameter(Mandatory = $true)]
    [System.Security.Cryptography.X509Certificates.X509Certificate2]$Certificate,
    [Parameter(Mandatory = $true)]
    [string]$Oid
  )

  foreach ($extension in $Certificate.Extensions) {
    if ($extension.Oid.Value -ne "2.5.29.37") {
      continue
    }
    $enhancedKeyUsage = [System.Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]$extension
    foreach ($usage in $enhancedKeyUsage.EnhancedKeyUsages) {
      if ($usage.Value -eq $Oid) {
        return $true
      }
    }
  }
  return $false
}

function Get-CertificateChainEvidence {
  param(
    [Parameter(Mandatory = $true)]
    [System.Security.Cryptography.X509Certificates.X509Certificate2]$Certificate
  )

  $chain = [System.Security.Cryptography.X509Certificates.X509Chain]::new()
  try {
    $chain.ChainPolicy.RevocationMode = [System.Security.Cryptography.X509Certificates.X509RevocationMode]::Online
    $chain.ChainPolicy.RevocationFlag = [System.Security.Cryptography.X509Certificates.X509RevocationFlag]::EntireChain
    $chain.ChainPolicy.VerificationFlags = [System.Security.Cryptography.X509Certificates.X509VerificationFlags]::NoFlag
    $chain.ChainPolicy.UrlRetrievalTimeout = [TimeSpan]::FromSeconds(15)
    $built = $chain.Build($Certificate)
    return [ordered]@{
      built = [bool]$built
      statusCount = [int]$chain.ChainStatus.Count
    }
  }
  finally {
    $chain.Dispose()
  }
}

function Get-ArtifactEvidence {
  param(
    [Parameter(Mandatory = $true)]
    [string]$Role,
    [Parameter(Mandatory = $true)]
    [string]$EnvironmentName
  )

  $artifactPath = [Environment]::GetEnvironmentVariable($EnvironmentName, "Process")
  if ([string]::IsNullOrWhiteSpace($artifactPath) -or -not (Microsoft.PowerShell.Management\Test-Path -LiteralPath $artifactPath -PathType Leaf)) {
    throw "Enterprise Authenticode artifact is unavailable."
  }
  $signature = Microsoft.PowerShell.Security\Get-AuthenticodeSignature -LiteralPath $artifactPath
  $signer = $signature.SignerCertificate
  $timestamp = $signature.TimeStamperCertificate
  if ($null -eq $signer -or $null -eq $timestamp) {
    throw "Enterprise Authenticode certificate evidence is unavailable."
  }
  $signerChain = Get-CertificateChainEvidence -Certificate $signer
  $timestampChain = Get-CertificateChainEvidence -Certificate $timestamp

  return [ordered]@{
    role = $Role
    status = $signature.Status.ToString()
    signatureType = $signature.SignatureType.ToString()
    signerThumbprint = $signer.Thumbprint.ToUpperInvariant()
    signerSubject = $signer.Subject
    signerHasCodeSigningEku = [bool](Test-CertificateEku -Certificate $signer -Oid "1.3.6.1.5.5.7.3.3")
    signerChainBuilt = [bool]$signerChain.built
    signerChainStatusCount = [int]$signerChain.statusCount
    timestampCertificatePresent = $true
    timestampHasTimeStampingEku = [bool](Test-CertificateEku -Certificate $timestamp -Oid "1.3.6.1.5.5.7.3.8")
    timestampChainBuilt = [bool]$timestampChain.built
    timestampChainStatusCount = [int]$timestampChain.statusCount
  }
}

try {
  $artifacts = @(
    Get-ArtifactEvidence -Role "main" -EnvironmentName "TUTTI_ENTERPRISE_WINDOWS_AUTHENTICODE_MAIN"
    Get-ArtifactEvidence -Role "elevate" -EnvironmentName "TUTTI_ENTERPRISE_WINDOWS_AUTHENTICODE_ELEVATE"
    Get-ArtifactEvidence -Role "installer" -EnvironmentName "TUTTI_ENTERPRISE_WINDOWS_AUTHENTICODE_INSTALLER"
  )
  $evidence = [ordered]@{
    schemaVersion = 1
    scope = "enterprise-windows-authenticode"
    artifacts = $artifacts
  }
  [Console]::Out.Write(($evidence | Microsoft.PowerShell.Utility\ConvertTo-Json -Compress -Depth 5))
}
catch {
  [Console]::Error.Write("Enterprise Windows Authenticode evidence collection failed.")
  exit 1
}
