param(
  [ValidateSet('read', 'click', 'focus', 'url')]
  [string]$Mode = 'read'
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class Win32Screen {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll", CharSet = CharSet.Auto)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam, uint fuFlags, uint uTimeout, out IntPtr lpdwResult);
  public const uint GW_HWNDNEXT = 2;
  public const int SW_RESTORE = 9;
  public const uint LEFTDOWN = 0x02;
  public const uint LEFTUP = 0x04;
  public const uint WM_GETOBJECT = 0x003D;
}
"@

$BROWSER_RE = 'Chrome|Edge|Firefox|Brave|Ulaa|Opera|Vivaldi|Arc'
$NOISE = @(
  'minimize', 'maximize', 'restore', 'close', 'system',
  'new tab', 'search tabs', 'tab search', 'extensions', 'profile',
  'customize and control google chrome', 'settings and more', 'show side panel',
  'side panel', 'bookmark this tab', 'bookmarks', 'reading list', 'downloads',
  'ask gemini', 'back', 'forward', 'reload', 'tab groups'
)

function Get-CleanName($el) {
  try { return (($el.Current.Name -replace '\s+', ' ').Trim()) } catch { return '' }
}

function Get-CleanHelp($el) {
  try { return (($el.Current.HelpText -replace '\s+', ' ').Trim()) } catch { return '' }
}

function Get-ElementLabel($el, [ref]$blankCount) {
  $nm = Get-CleanName $el
  if ($nm) { return $nm }
  $ht = Get-CleanHelp $el
  if ($ht) { return $ht }
  try {
    $lb = $el.Current.LabeledBy
    if ($lb) {
      $lbn = Get-CleanName $lb
      if ($lbn) { return $lbn }
    }
  } catch {}
  $ct = $el.Current.ControlType.ProgrammaticName -replace 'ControlType\.', ''
  if ($ct -in @('Edit', 'ComboBox')) {
    $blankCount.Value++
    return "Input box $($blankCount.Value)"
  }
  return ''
}

function Get-TargetWindow {
  $hwnd = [Win32Screen]::GetForegroundWindow()
  for ($i = 0; $i -lt 12 -and $hwnd -ne [IntPtr]::Zero; $i++) {
    if ([Win32Screen]::IsWindowVisible($hwnd)) {
      try {
        $el = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
        $nm = Get-CleanName $el
        if ($nm -and $nm -ne 'Rupali' -and $nm -ne 'J' -and $nm -ne 'Program Manager' -and $nm -ne 'Taskbar') {
          return $el
        }
      } catch {}
    }
    $hwnd = [Win32Screen]::GetWindow($hwnd, [Win32Screen]::GW_HWNDNEXT)
  }
  $root = [System.Windows.Automation.AutomationElement]::RootElement
  $wins = $root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
  foreach ($w in $wins) {
    try {
      $nm = Get-CleanName $w
      if ($nm -and $nm -ne 'Rupali' -and $nm -ne 'J' -and $nm -ne 'Program Manager' -and -not $w.Current.IsOffscreen) { return $w }
    } catch {}
  }
  return $null
}

function Get-InteractiveCondition($includeText = $false) {
  $types = @(
    [System.Windows.Automation.ControlType]::Button,
    [System.Windows.Automation.ControlType]::Hyperlink,
    [System.Windows.Automation.ControlType]::MenuItem,
    [System.Windows.Automation.ControlType]::TabItem,
    [System.Windows.Automation.ControlType]::Edit,
    [System.Windows.Automation.ControlType]::ComboBox,
    [System.Windows.Automation.ControlType]::CheckBox,
    [System.Windows.Automation.ControlType]::RadioButton,
    [System.Windows.Automation.ControlType]::ListItem
  )
  if ($includeText) {
    $types += [System.Windows.Automation.ControlType]::Text
    $types += [System.Windows.Automation.ControlType]::Group
  }
  $conds = $types | ForEach-Object {
    New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, $_)
  }
  return New-Object System.Windows.Automation.OrCondition($conds)
}

function Wake-BrowserDocument($win, $cond) {
  try {
    $h = [IntPtr]::new($win.Current.NativeWindowHandle)
    if ($h -ne [IntPtr]::Zero) {
      $res = [IntPtr]::Zero
      [Win32Screen]::SendMessageTimeout($h, [Win32Screen]::WM_GETOBJECT, [IntPtr]::Zero, [IntPtr]::new(-4), 2, 200, [ref]$res) | Out-Null
    }
  } catch {}
  $docCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Document)
  $doc = $win.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $docCond)
  if (-not $doc) { return $null }
  $all = $doc.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
  if ($all.Count -le 2) {
    Start-Sleep -Milliseconds 350
    $all = $doc.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
  }
  return @{ doc = $doc; items = $all }
}

function Click-Element($el) {
  $scrollPat = $null
  if ($el.TryGetCurrentPattern([System.Windows.Automation.ScrollItemPattern]::Pattern, [ref]$scrollPat)) {
    try { $scrollPat.ScrollIntoView() } catch {}
  }
  $rect = $el.Current.BoundingRectangle
  if (-not [double]::IsInfinity($rect.Width) -and $rect.Width -gt 2 -and $rect.Height -gt 2) {
    $cx = [int][Math]::Round($rect.Left + ($rect.Width / 2))
    $cy = [int][Math]::Round($rect.Top + ($rect.Height / 2))
    [Win32Screen]::SetCursorPos($cx, $cy) | Out-Null
    Start-Sleep -Milliseconds 60
    [Win32Screen]::mouse_event([Win32Screen]::LEFTDOWN, 0, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 40
    [Win32Screen]::mouse_event([Win32Screen]::LEFTUP, 0, 0, 0, [UIntPtr]::Zero)
    return $true
  }
  $inv = $null
  if ($el.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$inv)) {
    $inv.Invoke()
    return $true
  }
  $el.SetFocus()
  return $true
}

if ($Mode -eq 'focus') {
  $target = (($env:RUPALI_TARGET + $env:JARVIS_TARGET) + '').Trim().ToLowerInvariant()
  if (-not $target) {
    @{ ok = $false; error = 'Which window or tab should I switch to?' } | ConvertTo-Json -Compress
    exit 0
  }
  $root = [System.Windows.Automation.AutomationElement]::RootElement
  $wins = $root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
  $bestWin = $null
  $bestWinName = ''
  foreach ($w in $wins) {
    try {
      $nm = Get-CleanName $w
      if (-not $nm -or $nm -eq 'Rupali' -or $nm -eq 'J' -or $nm -eq 'Program Manager') { continue }
      if ($nm.ToLowerInvariant().Contains($target)) {
        $bestWin = $w
        $bestWinName = $nm
        break
      }
    } catch {}
  }
  if ($bestWin) {
    $h = [IntPtr]::new($bestWin.Current.NativeWindowHandle)
    if ($h -ne [IntPtr]::Zero) {
      if ([Win32Screen]::IsIconic($h)) { [Win32Screen]::ShowWindow($h, [Win32Screen]::SW_RESTORE) | Out-Null }
      [Win32Screen]::SetForegroundWindow($h) | Out-Null
      @{ ok = $true; switched = $bestWinName; kind = 'window' } | ConvertTo-Json -Compress
      exit 0
    }
  }
  $tabCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::TabItem)
  foreach ($w in $wins) {
    try {
      $nm = Get-CleanName $w
      if ($nm -notmatch $BROWSER_RE) { continue }
      $tabs = $w.FindAll([System.Windows.Automation.TreeScope]::Descendants, $tabCond)
      foreach ($t in $tabs) {
        $tn = Get-CleanName $t
        if ($tn -and $tn.ToLowerInvariant().Contains($target)) {
          $h = [IntPtr]::new($w.Current.NativeWindowHandle)
          if ($h -ne [IntPtr]::Zero) {
            if ([Win32Screen]::IsIconic($h)) { [Win32Screen]::ShowWindow($h, [Win32Screen]::SW_RESTORE) | Out-Null }
            [Win32Screen]::SetForegroundWindow($h) | Out-Null
            Start-Sleep -Milliseconds 120
          }
          Click-Element $t | Out-Null
          @{ ok = $true; switched = $tn; kind = 'tab' } | ConvertTo-Json -Compress
          exit 0
        }
      }
    } catch {}
  }
  @{ ok = $false; error = "Could not find an open window or tab matching $target." } | ConvertTo-Json -Compress
  exit 0
}

$win = Get-TargetWindow
if (-not $win) {
  @{ ok = $false; error = 'No active window found.' } | ConvertTo-Json -Compress
  exit 0
}

$winName = Get-CleanName $win
$isBrowser = $winName -match $BROWSER_RE

if ($Mode -eq 'url') {
  $foundUrl = ''
  if ($isBrowser) {
    $editCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Edit)
    $edits = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $editCond)
    foreach ($ed in $edits) {
      try {
        $nm = Get-CleanName $ed
        $vp = $null
        if ($ed.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
          $val = ($vp.Current.Value + '').Trim()
          if ($val -and ($nm -match 'Address|URL|search bar' -or $val -match '^https?://|^[a-z0-9-]+\.[a-z]{2,}')) {
            $foundUrl = $val
            break
          }
        }
      } catch {}
    }
  }
  $textCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Text)
  $texts = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $textCond)
  $snippets = @()
  $swUrl = [System.Diagnostics.Stopwatch]::StartNew()
  foreach ($t in $texts) {
    if ($swUrl.ElapsedMilliseconds -gt 2000) { break }
    try {
      if ($t.Current.IsOffscreen) { continue }
      $s = Get-CleanName $t
      if ($s -and $s.Length -ge 4 -and $snippets -notcontains $s) {
        $snippets += $s
        if ($snippets.Count -ge 15) { break }
      }
    } catch {}
  }
  @{ ok = $true; window = $winName; url = $foundUrl; text = ($snippets -join ' ') } | ConvertTo-Json -Compress
  exit 0
}

$cond = Get-InteractiveCondition $false
$docRes = $null
if ($isBrowser) { $docRes = Wake-BrowserDocument $win $cond }
$pageItems = if ($docRes -and $docRes.items -and $docRes.items.Count -gt 2) { $docRes.items } else { $null }
$all = if ($pageItems) { $pageItems } else { $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond) }
if (-not $pageItems -and $all.Count -le 6 -and $isBrowser) {
  Start-Sleep -Milliseconds 300
  $all = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
}

$sw = [System.Diagnostics.Stopwatch]::StartNew()

if ($Mode -eq 'read') {
  $seen = @{}
  $items = @()
  $blankCount = 0
  foreach ($el in $all) {
    if ($sw.ElapsedMilliseconds -gt 3500) { break }
    try {
      if ($el.Current.IsOffscreen -or -not $el.Current.IsEnabled) { continue }
      $nm = Get-ElementLabel $el ([ref]$blankCount)
      if (-not $nm -or $nm.Length -gt 80) { continue }
      $key = $nm.ToLowerInvariant()
      if ((-not $pageItems -and $NOISE -contains $key) -or $seen.ContainsKey($key)) { continue }
      $rect = $el.Current.BoundingRectangle
      if ($rect.Width -le 2 -or $rect.Height -le 2) { continue }
      $seen[$key] = $true
      $ct = $el.Current.ControlType.ProgrammaticName -replace 'ControlType\.', ''
      $items += @{ type = $ct; name = $nm }
      if ($items.Count -ge 20) { break }
    } catch {}
  }
  @{ ok = $true; window = $winName; items = $items } | ConvertTo-Json -Depth 4 -Compress
  exit 0
}

$target = (($env:RUPALI_TARGET + $env:JARVIS_TARGET) + '').Trim()
if (-not $target) {
  @{ ok = $false; error = 'No target specified.' } | ConvertTo-Json -Compress
  exit 0
}

$tLower = $target.ToLowerInvariant()
$tWords = @($tLower -split '[^a-z0-9]+' | Where-Object { $_ -and $_ -notin @('the','a','an','button','link','tab','icon','option','on','click','press','tap','open','field','box','space','empty','blank') })
if ($tWords.Count -eq 0) { $tWords = @($tLower) }
$wantsBlank = $tLower -match '\b(blank|empty|input|text box|textbox|field|space|search box|type here)\b'

function Find-BestMatch($elements) {
  $bestEl = $null; $bestName = ''; $bestScore = 0; $bestType = ''
  $blankCount = 0
  foreach ($el in $elements) {
    if ($sw.ElapsedMilliseconds -gt 3500) { break }
    try {
      if ($el.Current.IsOffscreen -or -not $el.Current.IsEnabled) { continue }
      $ct = $el.Current.ControlType.ProgrammaticName -replace 'ControlType\.', ''
      $nm = Get-ElementLabel $el ([ref]$blankCount)
      $ht = Get-CleanHelp $el
      if (-not $nm) { continue }
      $nLower = $nm.ToLowerInvariant()
      $hLower = $ht.ToLowerInvariant()
      $score = 0
      if ($nLower -eq $tLower -or $nLower -eq ($tWords -join ' ')) { $score = 100 }
      elseif ($nLower.StartsWith($tLower) -or ($hLower -and $hLower.StartsWith($tLower))) { $score = 80 }
      elseif ($nLower.Contains($tLower) -or ($hLower -and $hLower.Contains($tLower))) { $score = 65 }
      elseif ($wantsBlank -and $ct -in @('Edit', 'ComboBox')) { $score = 45 }
      else {
        $hits = 0
        foreach ($w in $tWords) {
          if ($nLower -match "(^|\b)$([regex]::Escape($w))(\b|$)" -or ($hLower -and $hLower -match "(^|\b)$([regex]::Escape($w))(\b|$)")) { $hits += 2 }
          elseif ($nLower.Contains($w) -or ($hLower -and $hLower.Contains($w))) { $hits += 1 }
        }
        if ($hits -gt 0 -and $hits -ge $tWords.Count) {
          $score = 20 + ($hits * 10) - [Math]::Min(15, [Math]::Floor($nm.Length / 8))
        }
      }
      if ($score -le 0) { continue }
      if ($ct -in @('Button','Hyperlink','MenuItem','TabItem','Edit','ComboBox')) { $score += 5 }
      if ($score -gt $bestScore) {
        $bestScore = $score; $bestEl = $el; $bestName = $nm; $bestType = $ct
      }
    } catch {}
  }
  return @{ el = $bestEl; name = $bestName; type = $bestType }
}

$match = Find-BestMatch $all
if (-not $match.el -and $pageItems) {
  $winAll = $win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
  $match = Find-BestMatch $winAll
}
if (-not $match.el -and $sw.ElapsedMilliseconds -lt 3000) {
  $broadRoot = if ($docRes -and $docRes.doc) { $docRes.doc } else { $win }
  $broad = $broadRoot.FindAll([System.Windows.Automation.TreeScope]::Descendants, (Get-InteractiveCondition $true))
  $match = Find-BestMatch $broad
}

if (-not $match.el -and $isBrowser -and -not $wantsBlank) {
  # Same-page in-browser fallback: focus browser, Ctrl+F finds and focuses links/buttons on the active page
  try {
    $wh = [IntPtr]::new($win.Current.NativeWindowHandle)
    if ($wh -ne [IntPtr]::Zero) { [Win32Screen]::SetForegroundWindow($wh) | Out-Null; Start-Sleep -Milliseconds 80 }
    $prevClip = try { [System.Windows.Forms.Clipboard]::GetText() } catch { '' }
    [System.Windows.Forms.Clipboard]::SetText($target)
    [System.Windows.Forms.SendKeys]::SendWait('^f')
    Start-Sleep -Milliseconds 120
    [System.Windows.Forms.SendKeys]::SendWait('^a^v')
    Start-Sleep -Milliseconds 180
    [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
    Start-Sleep -Milliseconds 120
    [System.Windows.Forms.SendKeys]::SendWait('{ESC}')
    Start-Sleep -Milliseconds 80
    [System.Windows.Forms.SendKeys]::SendWait('{ENTER}')
    if ($prevClip) { try { [System.Windows.Forms.Clipboard]::SetText($prevClip) } catch {} }
    @{ ok = $true; window = $winName; clicked = $target; type = 'InPageFind' } | ConvertTo-Json -Compress
    exit 0
  } catch {}
}

if (-not $match.el) {
  @{ ok = $false; window = $winName; error = "Could not find $target on $winName." } | ConvertTo-Json -Compress
  exit 0
}

try {
  Click-Element $match.el | Out-Null
  @{ ok = $true; window = $winName; clicked = $match.name; type = $match.type } | ConvertTo-Json -Compress
} catch {
  @{ ok = $false; window = $winName; error = $_.Exception.Message } | ConvertTo-Json -Compress
}
