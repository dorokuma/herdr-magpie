#requires -Version 5.1
# herdr-magpie installer for Windows, the install.sh counterpart.
# Copies layouts/ and mods/ next to where herdr-app reads them and validates
# both mods, keeping any mods\routing\config.json already there.
#
# Two modes: run from a clone or an unpacked release it installs the tree it
# sits in; piped into PowerShell (irm https://dorokuma.github.io/hm.ps1 | iex)
# there is no tree, so the release archive is downloaded with
# System32\curl.exe, its SHA-256 verified with Get-FileHash, unpacked with
# System32\tar.exe, and only then installed -- all inside this one script,
# because a .ps1 file downloaded to disk would not run under the default
# Restricted execution policy that irm | iex works around. The whole body
# sits in one script block so a failure throws without ever calling `exit`:
# inside irm | iex a bare exit would close the person's PowerShell window.
# Strict mode, the error preference and every variable stay inside that
# block too: above it nothing but comments and #requires stands, so piped
# into an interactive PowerShell session the script leaves the person's own
# session exactly as it found it, whether it succeeds or throws.

# $PSScriptRoot -- the script's own folder, empty inside the block -- and any
# CLI arguments (such as --no-switch) are handed in as parameters, so both a
# local invocation and a no-arg irm | iex pipeline behave identically.
& { param($InstallerScriptRoot, [string[]]$CliArgs)
  # Inside the block, never at the caller's scope: strict mode and the error
  # preference rule this install only.
  Set-StrictMode -Version Latest
  $ErrorActionPreference = 'Stop'

  $NoSwitch = $false
  $EnvNoSwitch = [string]$env:HERDR_MAGPIE_NO_SWITCH
  if (($EnvNoSwitch -ieq '1') -or ($EnvNoSwitch -ieq 'true')) {
    $NoSwitch = $true
  }
  if ($null -ne $CliArgs) {
    foreach ($arg in $CliArgs) {
      if ($arg -ieq '--no-switch') { $NoSwitch = $true }
    }
  }

  # Where herdr-app looks for mods, in the order its own src/mods.rs resolves it:
  #   1. a non-empty HERDR_APP_HOME
  #   2. a non-empty XDG_CONFIG_HOME -> <XDG_CONFIG_HOME>\herdr-app
  #   3. %USERPROFILE%\.config\herdr-app
  if (-not [string]::IsNullOrEmpty($env:HERDR_APP_HOME)) {
    $HerdrHome = $env:HERDR_APP_HOME
  } elseif (-not [string]::IsNullOrEmpty($env:XDG_CONFIG_HOME)) {
    $HerdrHome = Join-Path $env:XDG_CONFIG_HOME 'herdr-app'
  } else {
    if ([string]::IsNullOrEmpty($env:USERPROFILE)) {
      throw 'install.ps1: USERPROFILE is unset and neither HERDR_APP_HOME nor XDG_CONFIG_HOME is set. Refusing to guess an install location: set USERPROFILE or HERDR_APP_HOME and run again.'
    }
    $HerdrHome = Join-Path (Join-Path $env:USERPROFILE '.config') 'herdr-app'
  }

  # local mode: the script sits next to the tree a clone or an unpacked
  # release carries
  $SrcDir = $null
  if (-not [string]::IsNullOrEmpty($InstallerScriptRoot)) {
    if ((Test-Path -LiteralPath (Join-Path $InstallerScriptRoot 'layouts')) -and
        (Test-Path -LiteralPath (Join-Path $InstallerScriptRoot 'mods\routing')) -and
        (Test-Path -LiteralPath (Join-Path $InstallerScriptRoot 'mods\tabs-routing'))) {
      $SrcDir = $InstallerScriptRoot
    }
  }

  $Tmp = $null
  $StagedFiles = @()
  try {
    if ($null -eq $SrcDir) {
      # remote bootstrap: HERDR_MAGPIE_RELEASE_BASE overrides the release
      # server (its layout is GitHub's), HERDR_MAGPIE_VERSION pins the version
      # instead of resolving releases/latest. curl.exe and tar.exe are named
      # by their full System32 path because the ones Git for Windows ships
      # parse a path with a drive letter as scp syntax.
      $ReleaseBase = if (-not [string]::IsNullOrEmpty($env:HERDR_MAGPIE_RELEASE_BASE)) { $env:HERDR_MAGPIE_RELEASE_BASE } else { 'https://github.com/dorokuma/herdr-magpie/releases' }
      $CurlProtoArgs = if ($ReleaseBase -match '^https://') { @('--proto', '=https', '--proto-redir', '=https') } else { @() }
      $V = $env:HERDR_MAGPIE_VERSION
      $Curl = Join-Path $env:SystemRoot 'System32\curl.exe'
      $Tar = Join-Path $env:SystemRoot 'System32\tar.exe'
      if ([string]::IsNullOrEmpty($V)) {
        $LastExit = 0
        for ($try = 0; $try -lt 3; $try++) {
          $Url = & $Curl -fsSLI @CurlProtoArgs -o NUL -w '%{url_effective}' --max-time 30 '--' "$ReleaseBase/latest"
          $LastExit = $LASTEXITCODE
          if (($LastExit -eq 0) -and (([string]$Url).Trim() -match '/tag/v([0-9]+\.[0-9]+\.[0-9]+)$')) {
            $V = $Matches[1]
            break
          }
          if ($try -lt 2) { Start-Sleep -Seconds 2 }
        }
        if ([string]::IsNullOrEmpty($V) -and ($LastExit -ne 0)) {
          throw "install.ps1: could not resolve the latest release (curl exit $LastExit)"
        }
      }
      if ([string]::IsNullOrEmpty($V) -or $V -notmatch '^[0-9]+\.[0-9]+\.[0-9]+$') {
        throw 'install.ps1: could not resolve a valid release version. Set HERDR_MAGPIE_VERSION=X.Y.Z and run again.'
      }

      $Tmp = Join-Path ([IO.Path]::GetTempPath()) ('hm-' + [Guid]::NewGuid().ToString('N').Substring(0, 8))
      New-Item -ItemType Directory -Force -Path $Tmp | Out-Null

      # a connection to GitHub that drops mid-handshake is common on some
      # networks; three tries each, checking the exit code of a native
      # command that never raises
      function Get-File($Timeout, $Out, $Url) {
        for ($n = 0; $n -lt 3; $n++) {
          & $Curl -fsSL @CurlProtoArgs --max-time $Timeout -o "$Out" '--' $Url
          if ($LASTEXITCODE -eq 0) { return }
          Start-Sleep -Seconds 2
        }
        throw "install.ps1: download failed: $Url"
      }

      $TarballUrl = "$ReleaseBase/download/v$V/herdr-magpie-$V.tar.gz"
      Get-File 120 (Join-Path $Tmp 'pkg.tgz') $TarballUrl
      Get-File 30 (Join-Path $Tmp 'pkg.sha256') ($TarballUrl + '.sha256')

      # the checksum gates everything below: a mismatch stops the install
      # before the archive is unpacked and long before the install directory
      # is touched. An empty checksum file reads back as $null; the cast and
      # Trim() keep it a normalized string, so the comparison below -- not a
      # null-method error -- is what reports the mismatch.
      $Want = (([string](Get-Content -Raw -LiteralPath (Join-Path $Tmp 'pkg.sha256'))).Trim() -split '\s+')[0].ToLowerInvariant()
      $Got = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $Tmp 'pkg.tgz')).Hash.ToLowerInvariant()
      if ([string]::IsNullOrEmpty($Want) -or $Want -ne $Got) {
        throw "install.ps1: checksum mismatch for herdr-magpie-$V.tar.gz (published: $Want, actual: $Got). Nothing was installed."
      }

      $Pkg = Join-Path $Tmp 'pkg.tgz'
      $Entries = @(& $Tar tzf $Pkg)
      if ($LASTEXITCODE -ne 0) { throw "install.ps1: could not list the release archive (tar exit $LASTEXITCODE)" }
      foreach ($e in $Entries) {
        $line = ([string]$e).TrimEnd("`r")
        if ($line -match '^[/\\]|^[A-Za-z]:|\\|(^|/)\.\.(/|$)') {
          throw "install.ps1: the release archive has an unsafe entry ($line); nothing was installed."
        }
      }
      $VEntries = @(& $Tar tvzf $Pkg)
      if ($LASTEXITCODE -ne 0) { throw "install.ps1: could not inspect the release archive (tar exit $LASTEXITCODE)" }
      foreach ($ve in $VEntries) {
        $vline = ([string]$ve).TrimEnd("`r")
        if ([string]::IsNullOrEmpty($vline)) { continue }
        if ($vline -notmatch '^[-d]') {
          throw "install.ps1: the release archive has an unsafe entry ($vline); nothing was installed."
        }
      }

      $X = Join-Path $Tmp 'x'
      New-Item -ItemType Directory -Force -Path $X | Out-Null
      & $Tar xzf $Pkg -C $X
      if ($LASTEXITCODE -ne 0) { throw "install.ps1: could not unpack the release (tar exit $LASTEXITCODE)" }
      $SrcDir = Join-Path $X "herdr-magpie-$V"
      if (-not ((Test-Path -LiteralPath (Join-Path $SrcDir 'mods\routing')) -and (Test-Path -LiteralPath (Join-Path $SrcDir 'mods\tabs-routing')))) {
        throw 'install.ps1: the release is missing its mods; nothing was installed.'
      }
    }

    # Both entry points and the layout folder must exist before checking or
    # touching $HerdrHome so an incomplete tree never leaves a half install.
    foreach ($need in @('mods\routing\main.js', 'mods\tabs-routing\main.js')) {
      if (-not (Test-Path -LiteralPath (Join-Path $SrcDir $need) -PathType Leaf)) {
        throw "install.ps1: $need is missing from the files to install; nothing was installed."
      }
    }
    if (-not (Test-Path -LiteralPath (Join-Path $SrcDir 'layouts') -PathType Container)) {
      throw 'install.ps1: layouts is missing from the files to install; nothing was installed.'
    }

    # The herdr-app binary: on PATH first, then the folder the Windows
    # installer puts it in.
    $HerdrAppBin = $null
    $cmd = Get-Command herdr-app -ErrorAction SilentlyContinue
    if ($null -ne $cmd) {
      $HerdrAppBin = $cmd.Source
    } elseif (-not [string]::IsNullOrEmpty($env:LOCALAPPDATA)) {
      $candidate = Join-Path (Join-Path $env:LOCALAPPDATA 'Programs\herdr-app') 'herdr-app.exe'
      if (Test-Path -LiteralPath $candidate) { $HerdrAppBin = $candidate }
    }

    # Validate staged mods before touching $HerdrHome. Start-Process -Wait
    # handles GUI-subsystem herdr-app.exe reliably under PowerShell 5.1
    # Set-StrictMode where direct & invocation neither waits nor sets $LASTEXITCODE.
    if ($null -ne $HerdrAppBin) {
      foreach ($mod in @('mods\routing', 'mods\tabs-routing')) {
        $target = Join-Path $SrcDir $mod
        $proc = Start-Process -FilePath $HerdrAppBin -ArgumentList @('check', "`"$target`"") -Wait -NoNewWindow -PassThru
        if ($proc.ExitCode -ne 0) { throw "herdr-app check failed for $mod (exit $($proc.ExitCode))" }
      }
    }

    # Pick Magpie automatically only on first install; upgrades keep the active/custom layout.
    $FirstInstall = -not (
      (Test-Path -LiteralPath (Join-Path $HerdrHome 'layouts\Magpie.json') -PathType Leaf) -or
      (Test-Path -LiteralPath (Join-Path $HerdrHome 'mods\routing\VERSION') -PathType Leaf)
    )

    # Overlay the release's files onto the install: non-entry files are copied
    # first, stale *.js files removed from both mods, both main.js files swapped
    # in atomically, and VERSION flipped last, keeping any mods\routing\config.json
    # or personal files untouched. Everything uses -LiteralPath (no \* wildcards).
    function Test-DevArtifact([string]$Name) {
      if (($Name -ieq 'gpui-kit.d.ts') -or
          ($Name -ieq 'herdr.d.ts') -or
          ($Name -ieq '.DS_Store') -or
          ($Name -ieq '.state') -or
          ($Name -ilike '*.bak*') -or
          ($Name -ilike '*.error') -or
          ($Name -ilike '*.reset-*') -or
          ($Name -ilike '*.old-*')) {
        return $true
      }
      return $false
    }

    # File-by-file overlay: the old recursive Copy-Item re-nests a deep
    # destination under itself (mods\routing\icons\icons) and trips the
    # 260-character MAX_PATH limit on PowerShell 5.1. $Skip decides per
    # top-level name; everything below a kept entry is copied as-is,
    # exactly as the recursive copies did.
    function Copy-Tree($SrcDir, $DstDir, $Skip) {
      $srcRoot = [IO.Path]::GetFullPath($SrcDir)
      $dstRoot = [IO.Path]::GetFullPath($DstDir)
      Get-ChildItem -LiteralPath $srcRoot -Recurse -File -Force | ForEach-Object {
        $rel = $_.FullName.Substring($srcRoot.Length).TrimStart('\')
        $parts = $rel.Split('\')
        if (($null -ne $Skip) -and (& $Skip $parts[0])) { return }
        foreach ($seg in $parts) { if (Test-DevArtifact $seg) { return } }
        $target = Join-Path $dstRoot $rel
        $parent = [IO.Path]::GetDirectoryName($target)
        if (-not [IO.Directory]::Exists($parent)) {
          New-Item -ItemType Directory -Force -Path $parent | Out-Null
        }
        Copy-Item -LiteralPath $_.FullName -Destination $target -Force
      }
    }

    foreach ($d in @('layouts', 'mods\routing', 'mods\tabs-routing')) {
      New-Item -ItemType Directory -Force -Path (Join-Path $HerdrHome $d) | Out-Null
    }
    # Self-heal the historical nesting older installs left behind: cmd's
    # rd /s /q on the \?\ path (\?\UNC\ for shares) deletes it past the
    # 260-character MAX_PATH limit that PS 5.1's own delete trips on.
    $NestedIcons = [IO.Path]::GetFullPath((Join-Path $HerdrHome 'mods\routing\icons\icons'))
    if (Test-Path -LiteralPath $NestedIcons) {
      $ExtNested = if ($NestedIcons.StartsWith('\\?\')) { $NestedIcons } elseif ($NestedIcons.StartsWith('\\')) { '\\?\UNC\' + $NestedIcons.Substring(2) } else { '\\?\' + $NestedIcons }
      $env:__HM_RM = $ExtNested
      try { & $env:ComSpec /d /v:on /c 'rd /s /q "!__HM_RM!"' 2>$null | Out-Null } catch { } finally { Remove-Item Env:\__HM_RM -ErrorAction SilentlyContinue }
      $global:LASTEXITCODE = 0
      if (Test-Path -LiteralPath $NestedIcons) { Remove-Item -Recurse -Force -ErrorAction SilentlyContinue -LiteralPath $NestedIcons }
    }
    Copy-Tree (Join-Path $SrcDir 'layouts') (Join-Path $HerdrHome 'layouts') { param($n) ($n -eq 'Magpie.json') -or (Test-DevArtifact $n) }
    Copy-Tree (Join-Path $SrcDir 'mods\routing') (Join-Path $HerdrHome 'mods\routing') { param($n) ($n -eq 'config.json') -or ($n -eq 'main.js') -or ($n -eq 'VERSION') -or (Test-DevArtifact $n) }
    Copy-Tree (Join-Path $SrcDir 'mods\tabs-routing') (Join-Path $HerdrHome 'mods\tabs-routing') { param($n) ($n -eq 'main.js') -or (Test-DevArtifact $n) }
    foreach ($mod in @('mods\routing', 'mods\tabs-routing')) {
      Get-ChildItem -LiteralPath (Join-Path $HerdrHome $mod) -Filter '*.js' -Force -ErrorAction SilentlyContinue | Where-Object {
        ($_.Name -ne 'main.js') -and -not (Test-Path -LiteralPath (Join-Path (Join-Path $SrcDir $mod) $_.Name))
      } | ForEach-Object {
        Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue
      }
    }

    function Move-AtomicFile($TmpPath, $DstPath) {
      for ($try = 0; $try -lt 3; $try++) {
        try {
          if ([IO.File]::Exists($DstPath)) {
            [IO.File]::Replace($TmpPath, $DstPath, [System.Management.Automation.Language.NullString]::Value)
          } else {
            [IO.File]::Move($TmpPath, $DstPath)
          }
          return
        } catch {
          if ($try -ge 2) { throw }
          Start-Sleep -Milliseconds 150
        }
      }
    }

    $TmpTabs = Join-Path $HerdrHome 'mods\tabs-routing\.main.js.new'
    $DstTabs = Join-Path $HerdrHome 'mods\tabs-routing\main.js'
    $StagedFiles += $TmpTabs
    Copy-Item -Force -LiteralPath (Join-Path $SrcDir 'mods\tabs-routing\main.js') -Destination $TmpTabs
    Move-AtomicFile $TmpTabs $DstTabs

    $TmpMain = Join-Path $HerdrHome 'mods\routing\.main.js.new'
    $DstMain = Join-Path $HerdrHome 'mods\routing\main.js'
    $StagedFiles += $TmpMain
    Copy-Item -Force -LiteralPath (Join-Path $SrcDir 'mods\routing\main.js') -Destination $TmpMain
    Move-AtomicFile $TmpMain $DstMain

    $SrcLayout = Join-Path $SrcDir 'layouts\Magpie.json'
    if (Test-Path -LiteralPath $SrcLayout -PathType Leaf) {
      $DstLayout = Join-Path $HerdrHome 'layouts\Magpie.json'
      $TmpLayout = Join-Path $HerdrHome 'layouts\.Magpie.json.new'
      $StagedFiles += $TmpLayout
      if (-not (Test-Path -LiteralPath $DstLayout -PathType Leaf)) {
        Copy-Item -Force -LiteralPath $SrcLayout -Destination $TmpLayout
        Move-AtomicFile $TmpLayout $DstLayout
      } else {
        $HasJsonDepth = (Get-Command ConvertFrom-Json).Parameters.ContainsKey('Depth')
        $HasNoEnum = (Get-Command ConvertFrom-Json).Parameters.ContainsKey('NoEnumerate')
        function From-JsonText($Text) {
          if ($HasJsonDepth -and $HasNoEnum) { return ,($Text | ConvertFrom-Json -Depth 32 -NoEnumerate) }
          if ($HasJsonDepth) { return ,($Text | ConvertFrom-Json -Depth 32) }
          return ,($Text | ConvertFrom-Json)
        }
        $OldDoc = $null
        try {
          $OldDoc = From-JsonText (Get-Content -Raw -Encoding UTF8 -LiteralPath $DstLayout)
          if ($null -eq $OldDoc -or $OldDoc -is [array] -or -not ($OldDoc -is [psobject])) { $OldDoc = $null }
        } catch { $OldDoc = $null }
        if ($null -eq $OldDoc) {
          $Ts = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
          Copy-Item -Force -LiteralPath $DstLayout -Destination (Join-Path $HerdrHome "layouts\Magpie.json.corrupt.$Ts.bak")
          Copy-Item -Force -LiteralPath $SrcLayout -Destination $TmpLayout
          Move-AtomicFile $TmpLayout $DstLayout
        } else {
          try {
            $NewDoc = From-JsonText (Get-Content -Raw -Encoding UTF8 -LiteralPath $SrcLayout)
            $Anchors = @('sidebar','sidebar-top','sidebar-lists','sidebar-footer','spaces','agents','work','tabs','work-body','work-bottom','sheet','main','panel','panel-body','files','changes','routing')
            $Containers = @('sheet','work-body','panel-body','sidebar','sidebar-lists','work','work-bottom','root')
            function Clone-Obj($Obj) { if ($null -eq $Obj) { return $null }; return ,(From-JsonText (ConvertTo-Json -InputObject $Obj -Depth 32 -Compress)) }
            function Get-NodeId($Node) { if ($Node -is [psobject] -and $Node.PSObject.Properties['id'] -and $Node.id -is [string] -and $Node.id) { return $Node.id }; return '' }
            function Find-ById($Val, $Wanted) {
              if ($Val -is [array]) { foreach ($it in $Val) { $h = Find-ById $it $Wanted; if ($null -ne $h) { return $h } }; return $null }
              if (-not ($Val -is [psobject])) { return $null }
              if ((Get-NodeId $Val) -eq $Wanted) { return $Val }
              foreach ($p in $Val.PSObject.Properties) { $h = Find-ById $p.Value $Wanted; if ($null -ne $h) { return $h } }
              return $null
            }
            function Collect-Ids($Val, $Set) {
              if ($Val -is [array]) { foreach ($it in $Val) { Collect-Ids $it $Set }; return }
              if (-not ($Val -is [psobject])) { return }
              $nid = Get-NodeId $Val; if ($nid) { [void]$Set.Add($nid) }
              foreach ($p in $Val.PSObject.Properties) { Collect-Ids $p.Value $Set }
            }
            function Locate-Anchors($Val, $Owner, $List) {
              if ($Val -is [array]) {
                for ($i = 0; $i -lt $Val.Count; $i++) {
                  $it = $Val[$i]; $aid = Get-NodeId $it
                  if ($aid -and ($Anchors -contains $aid)) { [void]$List.Add(@{ id=$aid; node=$it; owner=$Owner; index=$i }) }
                  Locate-Anchors $it $Owner $List
                }; return
              }
              if (-not ($Val -is [psobject])) { return }
              $selfOwner = if (Get-NodeId $Val) { $Val } else { $Owner }
              foreach ($p in $Val.PSObject.Properties) { Locate-Anchors $p.Value $selfOwner $List }
            }
            $Out = Clone-Obj $NewDoc
            foreach ($p in $OldDoc.PSObject.Properties) {
              if ($p.Name -eq 'children') { continue }
              if ($p.Name -eq 'options') {
                if (-not $Out.PSObject.Properties['options'] -or $null -eq $Out.options) { $Out | Add-Member -Force -NotePropertyName 'options' -NotePropertyValue ([pscustomobject]@{}) }
                if ($p.Value -is [psobject]) { foreach ($op in $p.Value.PSObject.Properties) { if (-not $Out.options.PSObject.Properties[$op.Name]) { $Out.options | Add-Member -Force -NotePropertyName $op.Name -NotePropertyValue (Clone-Obj $op.Value) } } }
              } elseif (-not $Out.PSObject.Properties[$p.Name]) {
                $Out | Add-Member -Force -NotePropertyName $p.Name -NotePropertyValue (Clone-Obj $p.Value)
              }
            }
            $oldLH = if ($OldDoc.PSObject.Properties['link_handlers'] -and $OldDoc.link_handlers -is [array]) { @($OldDoc.link_handlers) } else { @() }
            $newLH = if ($Out.PSObject.Properties['link_handlers'] -and $Out.link_handlers -is [array]) { @($Out.link_handlers) } else { @() }
            if ($oldLH.Count -gt 0 -or $newLH.Count -gt 0) {
              $mergedLH = [System.Collections.ArrayList]@()
              foreach ($h in ($newLH + $oldLH)) { $hs = (ConvertTo-Json -InputObject $h -Depth 16 -Compress); if (-not ($mergedLH | Where-Object { (ConvertTo-Json -InputObject $_ -Depth 16 -Compress) -eq $hs })) { [void]$mergedLH.Add((Clone-Obj $h)) } }
              $Out | Add-Member -Force -NotePropertyName 'link_handlers' -NotePropertyValue @($mergedLH)
            }
            $oldFound = [System.Collections.ArrayList]@(); Locate-Anchors $OldDoc $null $oldFound
            $wrapped = [System.Collections.Generic.HashSet[string]]::new()
            foreach ($of in $oldFound) {
              if ($wrapped.Contains($of.id)) { continue }
              $curFound = [System.Collections.ArrayList]@(); Locate-Anchors $Out $null $curFound
              $tgt = $null; foreach ($nf in $curFound) { if ($nf.id -eq $of.id) { $tgt = $nf; break } }
              if ($null -eq $tgt) { continue }
              $oid = Get-NodeId $of.owner
              if (-not $oid -or ($Anchors -contains $oid) -or ($Containers -contains $oid)) { continue }
              if ($null -ne (Find-ById $Out $oid)) { continue }
              $wrap = Clone-Obj $of.owner
              if (-not ($wrap.PSObject.Properties['children'] -and $wrap.children -is [array])) { continue }
              $hasOtherAnchor = $false; foreach ($wk in $wrap.children) { $wkid = Get-NodeId $wk; if ($wkid -and $wkid -ne $of.id -and ($Anchors -contains $wkid)) { $hasOtherAnchor = $true; break } }
              if ($hasOtherAnchor) { continue }
              $at = -1; for ($wi = 0; $wi -lt $wrap.children.Count; $wi++) { if ((Get-NodeId $wrap.children[$wi]) -eq $of.id) { $at = $wi; break } }
              if ($at -lt 0) { continue }
              $freshNode = Clone-Obj $tgt.node
              if ($of.node.PSObject.Properties['size']) { $freshNode | Add-Member -Force -NotePropertyName 'size' -NotePropertyValue (Clone-Obj $of.node.size) }
              $wkArr = @($wrap.children); $wkArr[$at] = $freshNode; $wrap.children = $wkArr
              if ($tgt.owner -is [psobject] -and $tgt.owner.PSObject.Properties['children'] -and $tgt.owner.children -is [array]) {
                $tArr = @($tgt.owner.children); $tArr[$tgt.index] = $wrap; $tgt.owner.children = $tArr; [void]$wrapped.Add($of.id)
              }
            }
            $globalIds = [System.Collections.Generic.HashSet[string]]::new(); Collect-Ids $Out $globalIds
            foreach ($cid in $Containers) {
              $oC = Find-ById $OldDoc $cid; $nC = Find-ById $Out $cid
              if (-not ($oC -is [psobject] -and $oC.PSObject.Properties['children'] -and $oC.children -is [array])) { continue }
              if (-not ($nC -is [psobject] -and $nC.PSObject.Properties['children'] -and $nC.children -is [array])) { continue }
              $outKids = [System.Collections.ArrayList]@($nC.children)
              $have = [System.Collections.Generic.HashSet[string]]::new(); foreach ($nk in $outKids) { [void]$have.Add((ConvertTo-Json -InputObject $nk -Depth 32 -Compress)) }
              $taken = [System.Collections.Generic.HashSet[string]]::new()
              $at = -1
              $leadPos = 0
              foreach ($cand in $oC.children) {
                $kidId = Get-NodeId $cand
                if ($kidId) {
                  $hit = -1; for ($ki = 0; $ki -lt $outKids.Count; $ki++) { if ((Get-NodeId $outKids[$ki]) -eq $kidId) { $hit = $ki; break } }
                  if ($hit -ge 0) { $at = $hit; continue }
                }
                $candIds = [System.Collections.Generic.HashSet[string]]::new(); Collect-Ids $cand $candIds
                $collides = $false; foreach ($ci in $candIds) { if ($globalIds.Contains($ci)) { $collides = $true; break } }
                if ($collides) { continue }
                $sig = (ConvertTo-Json -InputObject $cand -Depth 32 -Compress)
                if ($have.Contains($sig) -or $taken.Contains($sig)) { continue }
                [void]$taken.Add($sig)
                $copy = Clone-Obj $cand
                if ($at -ge 0) { $pos = $at + 1; $outKids.Insert($pos, $copy); $at = $pos } else { $outKids.Insert($leadPos, $copy); $leadPos++ }
                [void]$have.Add($sig); Collect-Ids $copy $globalIds
              }
              $nC.children = @($outKids)
            }
            $JsonOut = (ConvertTo-Json -InputObject $Out -Depth 32) + "`n"
            [void](From-JsonText $JsonOut)
            [IO.File]::WriteAllText($TmpLayout, $JsonOut, [Text.UTF8Encoding]::new($false))
            Move-AtomicFile $TmpLayout $DstLayout
          } catch {
            [Console]::Error.WriteLine("install.ps1: warning: could not merge layouts/Magpie.json; kept existing layout unchanged: $($_.Exception.Message)")
          }
        }
      }
    }

    $SrcVer = Join-Path $SrcDir 'mods\routing\VERSION'
    if (Test-Path -LiteralPath $SrcVer -PathType Leaf) {
      $TmpVer = Join-Path $HerdrHome 'mods\routing\.VERSION.new'
      $DstVer = Join-Path $HerdrHome 'mods\routing\VERSION'
      $StagedFiles += $TmpVer
      Copy-Item -Force -LiteralPath $SrcVer -Destination $TmpVer
      Move-AtomicFile $TmpVer $DstVer
    }

    if ($null -ne $HerdrAppBin) {
      # switching the layout is a nicety, never a reason to fail an install
      if ($FirstInstall -and -not $NoSwitch) {
        try {
          # PowerShell 5.1 (and 7.x in Legacy argument passing) strips the
          # double quotes out of a bare JSON argument; escaping them as \" is
          # what the JSON survives as there, and only there. The
          # PSNativeCommandArgumentPassing variable does not exist before 7.3,
          # and a missing variable is exactly the Legacy behaviour 7.0-7.2
          # ship, so absence is Legacy too.
          $argPassVar = Get-Variable -Name PSNativeCommandArgumentPassing -ErrorAction SilentlyContinue
          $legacy = ($null -eq $argPassVar) -or ($argPassVar.Value -eq 'Legacy')
          if ($legacy) {
            & $HerdrAppBin do layout.switch '{\"name\":\"Magpie\"}' *>$null
          } else {
            & $HerdrAppBin do layout.switch '{"name":"Magpie"}' *>$null
          }
        } catch { }
      }
    }

    Write-Output "Installed herdr-magpie into $HerdrHome"
  } finally {
    foreach ($f in $StagedFiles) {
      if (Test-Path -LiteralPath $f) {
        Remove-Item -Force -ErrorAction SilentlyContinue -LiteralPath $f
      }
    }
    if ($null -ne $Tmp) {
      Remove-Item -Recurse -Force -ErrorAction SilentlyContinue -LiteralPath $Tmp
    }
  }

  # a successful install ends 0: the best-effort layout.switch above may have
  # left a non-zero $LASTEXITCODE behind, and it must not poison the exit
  # code whoever invoked this script reads. Resetting the variable -- rather
  # than calling `exit` -- is what keeps `irm ... | iex` from closing the
  # person's PowerShell window: a bare exit inside iex terminates the host
  # shell itself.
  $global:LASTEXITCODE = 0
  return
} $PSScriptRoot $args
