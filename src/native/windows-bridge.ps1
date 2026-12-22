# One command: windows-bridge.ps1 <base64 JSON argument list> <simulator.exe>
# Many: windows-bridge.ps1 serve, then one request and one response per line (see the end).
param([string]$EncodedArgs, [string]$SimulatorPath)
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding $false
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, UIAutomationProvider, System.Drawing, Accessibility
$references = [Accessibility.IAccessible], [System.Windows.Automation.AutomationElement], [System.Windows.Automation.ControlType],
  [System.Windows.Automation.Provider.IRawElementProviderSimple] | ForEach-Object { $_.Assembly.Location }
Add-Type -ReferencedAssemblies $references -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class GarminWin {
 // Loads the providers for standard Windows controls. UI Automation does that by itself, but fails
 // when the caller is a script, and then every label, button and field is a "Pane" with no value.
 [System.Runtime.CompilerServices.MethodImpl(System.Runtime.CompilerServices.MethodImplOptions.NoInlining)]
 public static void LoadControlProviders() {
   System.Windows.Automation.ClientSettings.RegisterClientSideProviders(new System.Windows.Automation.ClientSideProviderDescription[0]);
 }
 [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
 [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
 [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] private static extern uint GetLongPathName(string path, System.Text.StringBuilder value, uint size);
 // Windows reports a process under its long path, even when it was started through a short one (C:\Users\RUNNER~1).
 public static string LongPath(string path) {
   var value = new System.Text.StringBuilder(32768);
   uint length = GetLongPathName(path, value, (uint)value.Capacity);
   return length == 0 || length >= value.Capacity ? path : value.ToString();
 }
 [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
 [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr context);
 [DllImport("user32.dll")] public static extern IntPtr MonitorFromWindow(IntPtr h, uint flags);
 [DllImport("shcore.dll")] public static extern int GetDpiForMonitor(IntPtr monitor, int type, out uint x, out uint y);
 [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
 [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref POINT p);
 [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
 [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
 [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
 [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
 [DllImport("user32.dll")] public static extern IntPtr SendMessageTimeout(IntPtr h, uint message, UIntPtr w, IntPtr l, uint flags, uint timeout, out UIntPtr result);
 [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint process);
 [DllImport("oleacc.dll")] private static extern int AccessibleObjectFromWindow(IntPtr h, uint objectId, ref Guid iid, [MarshalAs(UnmanagedType.Interface)] out Accessibility.IAccessible accessible);
 public static void InvokeDefaultAction(IntPtr h) {
   var iid = new Guid("618736e0-3c3d-11cf-810c-00aa00389b71");
   Accessibility.IAccessible accessible;
   int hr = AccessibleObjectFromWindow(h, 0xfffffffc, ref iid, out accessible);
   if (hr != 0) Marshal.ThrowExceptionForHR(hr);
   try {
     if (String.IsNullOrEmpty(accessible.get_accDefaultAction(0))) throw new InvalidOperationException("Element has no native default action");
     accessible.accDoDefaultAction(0);
   } finally { Marshal.ReleaseComObject(accessible); }
 }
 [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr dc, uint flags);
 [DllImport("user32.dll")] public static extern IntPtr GetMenu(IntPtr h);
 [DllImport("user32.dll")] public static extern IntPtr GetSubMenu(IntPtr h, int index);
 [DllImport("user32.dll")] public static extern int GetMenuItemCount(IntPtr h);
 [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetMenuString(IntPtr h, uint item, System.Text.StringBuilder value, int max, uint flags);
 [DllImport("user32.dll")] public static extern uint GetMenuItemID(IntPtr h, int index);
 [DllImport("user32.dll")] public static extern uint GetMenuState(IntPtr h, uint item, uint flags);
 private delegate bool WindowCallback(IntPtr h, IntPtr l);
 [DllImport("user32.dll")] private static extern bool EnumWindows(WindowCallback callback, IntPtr l);
 [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr h);
 [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetWindowText(IntPtr h, System.Text.StringBuilder value, int max);
 public static string Title(IntPtr h) { var value = new System.Text.StringBuilder(512); GetWindowText(h, value, 512); return value.ToString(); }
 // .NET's MainWindowHandle is whichever unowned window is in front, which may be a memory or
 // heat map window. The watch is the one whose title starts with "CIQ Simulator".
 public static IntPtr WatchWindow(int process, IntPtr fallback) {
   IntPtr found = IntPtr.Zero;
   EnumWindows(delegate(IntPtr h, IntPtr l) {
     uint owner; GetWindowThreadProcessId(h, out owner);
     if (owner != process || !IsWindowVisible(h) || !Title(h).StartsWith("CIQ Simulator")) return true;
     found = h; return false;
   }, IntPtr.Zero);
   return found == IntPtr.Zero ? fallback : found;
 }
 private static string MenuTitle(IntPtr menu, int index) {
   var value = new System.Text.StringBuilder(512); GetMenuString(menu, (uint)index, value, 512, 1024);
   return value.ToString().Split('\t')[0].Replace("&", "").Trim();
 }
 public static System.Collections.ArrayList ListMenu(IntPtr window) {
   var items = new System.Collections.ArrayList(); UIntPtr result; IntPtr bar = GetMenu(window);
   SendMessageTimeout(window, 0x116, new UIntPtr((ulong)bar.ToInt64()), IntPtr.Zero, 2, 1000, out result); // WM_INITMENU
   ListMenu(window, bar, new string[0], items);
   return items;
 }
 private static void ListMenu(IntPtr window, IntPtr menu, string[] parent, System.Collections.ArrayList items) {
   for (int i = 0; i < GetMenuItemCount(menu); i++) {
     string title = MenuTitle(menu, i);
     if (title == "" || (parent.Length == 0 && (title == "Window" || title == "Help"))) continue;
     var path = new string[parent.Length + 1]; parent.CopyTo(path, 0); path[parent.Length] = title;
     uint state = GetMenuState(menu, (uint)i, 1024); IntPtr submenu = GetSubMenu(menu, i);
     var item = new System.Collections.Hashtable();
     item["path"] = path; item["enabled"] = (state & 3) == 0; item["checked"] = (state & 8) != 0; item["hasSubmenu"] = submenu != IntPtr.Zero;
     items.Add(item);
     if (submenu == IntPtr.Zero) continue;
     UIntPtr result; // WM_INITMENUPOPUP lets the app update check marks first, as when a person opens the menu.
     SendMessageTimeout(window, 0x117, new UIntPtr((ulong)submenu.ToInt64()), new IntPtr(i), 2, 1000, out result);
     ListMenu(window, submenu, path, items);
   }
 }
 [DllImport("user32.dll", CharSet=CharSet.Unicode, EntryPoint="SendMessageW")] private static extern IntPtr SendText(IntPtr h, uint message, IntPtr w, System.Text.StringBuilder l);
 [DllImport("user32.dll", CharSet=CharSet.Unicode, EntryPoint="SendMessageW")] private static extern IntPtr SendNumber(IntPtr h, uint message, IntPtr w, IntPtr l);
 [DllImport("user32.dll", EntryPoint="GetParent")] private static extern IntPtr ParentOf(IntPtr h);
 [DllImport("user32.dll")] private static extern int GetDlgCtrlID(IntPtr h);
 public static string[] ComboChoices(IntPtr combo) {
   var choices = new string[Math.Max(0, SendNumber(combo, 0x146, IntPtr.Zero, IntPtr.Zero).ToInt32())]; // CB_GETCOUNT
   for (int i = 0; i < choices.Length; i++) {
     var text = new System.Text.StringBuilder(SendNumber(combo, 0x149, new IntPtr(i), IntPtr.Zero).ToInt32() + 1); // CB_GETLBTEXTLEN
     SendText(combo, 0x148, new IntPtr(i), text); // CB_GETLBTEXT
     choices[i] = text.ToString();
   }
   return choices;
 }
 // Selecting by message tells the program nothing, so the notices a click would send follow.
 public static void ChooseCombo(IntPtr combo, int index) {
   SendNumber(combo, 0x14E, new IntPtr(index), IntPtr.Zero); // CB_SETCURSEL
   UIntPtr result;
   foreach (int notice in new[] { 9, 1 }) // CBN_SELENDOK, CBN_SELCHANGE
     SendMessageTimeout(ParentOf(combo), 0x111, new UIntPtr((uint)((notice << 16) | (GetDlgCtrlID(combo) & 0xFFFF))), combo, 2, 1000, out result);
 }

 [StructLayout(LayoutKind.Sequential)] public struct SYSTEMTIME { public ushort Year, Month, DayOfWeek, Day, Hour, Minute, Second, Milliseconds; }
 [DllImport("kernel32.dll", SetLastError=true)] private static extern IntPtr OpenProcess(uint access, bool inherit, uint process);
 [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr h);
 [DllImport("kernel32.dll")] private static extern IntPtr VirtualAllocEx(IntPtr process, IntPtr address, UIntPtr size, uint type, uint protect);
 [DllImport("kernel32.dll")] private static extern bool VirtualFreeEx(IntPtr process, IntPtr address, UIntPtr size, uint type);
 [DllImport("kernel32.dll")] private static extern bool WriteProcessMemory(IntPtr process, IntPtr address, ref SYSTEMTIME value, UIntPtr size, IntPtr written);
 [DllImport("kernel32.dll")] private static extern bool ReadProcessMemory(IntPtr process, IntPtr address, out SYSTEMTIME value, UIntPtr size, IntPtr read);
 // A date picker reads and writes its date through a pointer, which must be valid in its own process.
 private static bool DateMessage(IntPtr picker, uint message, ref SYSTEMTIME value) {
   uint owner; GetWindowThreadProcessId(picker, out owner);
   IntPtr process = OpenProcess(0x38, false, owner); // PROCESS_VM_OPERATION | READ | WRITE
   if (process == IntPtr.Zero) return false;
   var size = new UIntPtr(16); IntPtr memory = VirtualAllocEx(process, IntPtr.Zero, size, 0x3000, 4);
   try {
     if (memory == IntPtr.Zero || !WriteProcessMemory(process, memory, ref value, size, IntPtr.Zero)) return false;
     bool reading = message == 0x1001;
     long result = SendNumber(picker, message, IntPtr.Zero, memory).ToInt64(); // GDT_VALID is 0
     return reading ? result == 0 && ReadProcessMemory(process, memory, out value, size, IntPtr.Zero) : result != 0;
   } finally {
     if (memory != IntPtr.Zero) VirtualFreeEx(process, memory, UIntPtr.Zero, 0x8000);
     CloseHandle(process);
   }
 }
 public static string GetDate(IntPtr picker) {
   var v = new SYSTEMTIME();
   if (!DateMessage(picker, 0x1001, ref v) || v.Year == 0) return ""; // DTM_GETSYSTEMTIME
   return new DateTime(v.Year, v.Month, v.Day, v.Hour, v.Minute, v.Second, DateTimeKind.Local).ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss'Z'");
 }
 private static bool SameTime(SYSTEMTIME a, SYSTEMTIME b) {
   return a.Year == b.Year && a.Month == b.Month && a.Day == b.Day && a.Hour == b.Hour && a.Minute == b.Minute && a.Second == b.Second;
 }
 private static void SendKey(IntPtr h, uint key) {
   UIntPtr result;
   SendMessageTimeout(h, 0x100, new UIntPtr(key), new IntPtr(1), 2, 1000, out result); // WM_KEYDOWN
   SendMessageTimeout(h, 0x101, new UIntPtr(key), new IntPtr(1), 2, 1000, out result); // WM_KEYUP
 }
 // Setting a date by message tells the program nothing, and its notice cannot be sent from another
 // process. The picker sends it when a key changes the date, so one part goes up and down again. Where
 // that ends on another day (29 February, one year up and down) or does nothing, the next part is tried.
 public static bool SetDate(IntPtr picker, string iso) {
   DateTime d = DateTime.Parse(iso, System.Globalization.CultureInfo.InvariantCulture, System.Globalization.DateTimeStyles.AdjustToUniversal).ToLocalTime();
   var v = new SYSTEMTIME { Year = (ushort)d.Year, Month = (ushort)d.Month, DayOfWeek = (ushort)d.DayOfWeek, Day = (ushort)d.Day, Hour = (ushort)d.Hour, Minute = (ushort)d.Minute, Second = (ushort)d.Second };
   for (int part = 0; part < 8; part++) {
     SYSTEMTIME up = v, down = v;
     if (!DateMessage(picker, 0x1002, ref down)) return false; // DTM_SETSYSTEMTIME
     SendKey(picker, 0x26); // VK_UP
     bool changed = DateMessage(picker, 0x1001, ref up) && !SameTime(up, v);
     SendKey(picker, 0x28); // VK_DOWN
     if (changed && DateMessage(picker, 0x1001, ref down) && SameTime(down, v)) return true;
     SendKey(picker, 0x27); // VK_RIGHT
   }
   return false;
 }
 public static bool PressMenu(IntPtr window, string[] path) {
   IntPtr menu = GetMenu(window); int index = -1;
   for (int depth = 0; depth < path.Length; depth++) {
     if (depth > 0) menu = GetSubMenu(menu, index);
     index = -1;
     for (int i = 0; i < GetMenuItemCount(menu); i++) if (MenuTitle(menu, i) == path[depth]) { index = i; break; }
     if (index < 0) throw new ArgumentException("Menu item '" + path[depth] + "' not found in '" + String.Join(" > ", path) + "'");
     if ((GetMenuState(menu, (uint)index, 1024) & 3) != 0) throw new ArgumentException("Menu item is disabled: " + path[depth]);
   }
   uint id = GetMenuItemID(menu, index);
   if (id == UInt32.MaxValue) throw new ArgumentException("'" + String.Join(" > ", path) + "' is a submenu");
   return PostMessage(window, 0x111, new UIntPtr(id), IntPtr.Zero); // WM_COMMAND
 }
 [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint msg, UIntPtr w, IntPtr l);
 [DllImport("user32.dll")] private static extern IntPtr WindowFromPoint(POINT p);
 [DllImport("user32.dll")] private static extern IntPtr GetAncestor(IntPtr h, uint flags);
 // The window that would get a click at this point instead of the watch's; null if there is none.
 public static string CoverAt(IntPtr watch, int x, int y) {
   IntPtr top = GetAncestor(WindowFromPoint(new POINT { X = x, Y = y }), 2); // GA_ROOT
   if (top == watch) return null;
   string title = Title(top);
   return title == "" ? "another window" : title;
 }
 [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
 [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint x, uint y, uint d, UIntPtr e);
 [DllImport("user32.dll")] public static extern void keybd_event(byte v, byte s, uint f, UIntPtr e);
}
'@
[GarminWin]::LoadControlProviders()
if (![GarminWin]::SetProcessDpiAwarenessContext([IntPtr](-4))) { [void][GarminWin]::SetProcessDPIAware() }
# Each command answers once with `output`; the end of this script sends that answer.
function output($v) { $script:answer = $v }
function opt($name, $default) { $i = [array]::IndexOf($a, $name); if ($i -ge 0 -and $i + 1 -lt $a.Count) { return $a[$i+1] }; return $default }
function simulator {
  if (!$SimulatorPath) { throw 'Missing Garmin simulator executable path' }
  $expected = [GarminWin]::LongPath([IO.Path]::GetFullPath($SimulatorPath))
  $candidates = @(Get-Process simulator -ErrorAction SilentlyContinue | Where-Object {
    $_.MainWindowHandle -ne 0 -and $_.Path -and [string]::Equals([GarminWin]::LongPath([IO.Path]::GetFullPath($_.Path)), $expected, [StringComparison]::OrdinalIgnoreCase)
  })
  if ($candidates.Count -gt 1) { throw 'Multiple Garmin simulators match the SDK executable; close the extra instances' }
  if ($candidates.Count -eq 1) {
    $window=[GarminWin]::WatchWindow($candidates[0].Id,$candidates[0].MainWindowHandle)
    return Add-Member -InputObject $candidates[0] -NotePropertyName Watch -NotePropertyValue $window -PassThru
  }
}
function win { $p = simulator; if (!$p) { throw 'Connect IQ simulator window is not running' }; return $p }
function focusWindow($process) {
  $handle=$process.Watch
  if ([GarminWin]::IsIconic($handle)) { [void][GarminWin]::ShowWindow($handle,9) }
  for ($i=0; $i -lt 2; $i++) {
    if ([GarminWin]::GetForegroundWindow() -eq $handle) { break }
    [void][GarminWin]::SetForegroundWindow($handle)
    # Cross-process activation is asynchronous; wait for the target to process it.
    $result=[UIntPtr]::Zero
    if ([GarminWin]::SendMessageTimeout($handle,0,[UIntPtr]::Zero,[IntPtr]::Zero,2,1000,[ref]$result) -eq [IntPtr]::Zero) { throw 'Simulator window did not respond while waiting for focus' }
    if ([GarminWin]::GetForegroundWindow() -eq $handle) { break }
    if ($i -eq 0) { Start-Sleep -Milliseconds 100 }
  }
  $foreground=[GarminWin]::GetForegroundWindow()
  $response=@{ok=($foreground -eq $handle); foregroundWindowId=$foreground.ToInt64()}
  if (!$response.ok) { $response.error='Windows did not focus the simulator. Bring its main window to the foreground and retry.' }
  return $response
}
function inputWindow {
  $process=win
  if ([GarminWin]::GetForegroundWindow() -ne $process.Watch) { throw 'Simulator is not the foreground window; no input was sent. Bring its main window to the foreground and retry.' }
  return $process
}
# The mouse acts on whatever is on top at a point, which can be a window that always stays on top.
function uncovered($process,$x,$y) {
  $cover=[GarminWin]::CoverAt($process.Watch,$x,$y)
  if ($null -ne $cover) { throw "The simulator is covered by ""$cover""; no input was sent." }
}
function root($p) { [System.Windows.Automation.AutomationElement]::FromHandle($p.Watch) }
# The simulator's windows, the watch first. Windows opened from another one appear inside it.
function appWindows($process) {
  $list=@(root $process)
  $condition=New-Object System.Windows.Automation.PropertyCondition ([System.Windows.Automation.AutomationElement]::ProcessIdProperty),$process.Id
  foreach ($window in [System.Windows.Automation.AutomationElement]::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children,$condition)) {
    if ($window.Current.NativeWindowHandle -ne $process.Watch.ToInt64() -and $window.Current.ControlType -eq [System.Windows.Automation.ControlType]::Window) { $list += $window }
  }
  return ,$list
}
function elementAt($process,$route) {
  $kids=appWindows $process
  foreach ($part in $route.Split('.')) {
    $i=0; if (![int]::TryParse($part,[ref]$i) -or $i -lt 0 -or $i -ge $kids.Count) { throw 'Invalid or stale element path; inspect again' }
    $el=$kids[$i]; $kids=children $el
  }
  return $el
}
function addDialogs($el,$route,$isWatch) {
  if (!$isWatch) { $script:count=0; [void]$script:dialogs.Add((tree $el $route 0 12)) }
  $kids=children $el
  for ($i=0; $i -lt $kids.Count; $i++) { if ($kids[$i].Current.ControlType -eq [System.Windows.Automation.ControlType]::Window) { addDialogs $kids[$i] ($route + $i) $false } }
}
function children($el) { $w=[System.Windows.Automation.TreeWalker]::ControlViewWalker; $r=@(); $c=$w.GetFirstChild($el); while ($null -ne $c) { $r += $c; $c=$w.GetNextSibling($c) }; return ,$r }
function invokeElement($el) {
  $process = win
  if ($el.Current.ProcessId -ne $process.Id -or !$el.Current.IsEnabled) { throw 'Element is disabled or belongs to another process' }
  $pattern=$null
  if ($el.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern,[ref]$pattern)) { $pattern.Invoke(); return }
  $handle=[IntPtr]$el.Current.NativeWindowHandle; $owner=[uint32]0
  if ($handle -eq [IntPtr]::Zero) { throw 'Element has no native window or invocation pattern' }
  [void][GarminWin]::GetWindowThreadProcessId($handle,[ref]$owner)
  if ($owner -ne $process.Id) { throw 'Native control belongs to another process' }
  # wxWidgets buttons expose MSAA default actions instead of UI Automation InvokePattern.
  [GarminWin]::InvokeDefaultAction($handle)
}
function storageEditor($process) {
  $name = New-Object System.Windows.Automation.PropertyCondition ([System.Windows.Automation.AutomationElement]::NameProperty),'Modify Object Store'
  $owner = New-Object System.Windows.Automation.PropertyCondition ([System.Windows.Automation.AutomationElement]::ProcessIdProperty),$process.Id
  $condition = New-Object System.Windows.Automation.AndCondition $name,$owner
  return (root $process).FindFirst([System.Windows.Automation.TreeScope]::Subtree,$condition)
}
function awaitWinRT($operation, $type) {
  $method = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' } | Select-Object -First 1
  $task = $method.MakeGenericMethod($type).Invoke($null, @($operation)); $task.GetAwaiter().GetResult()
}
function tree($el,$route,$depth,$max) {
  $script:count++; $kids=children $el; $info=$el.Current
  $node=@{path=@($route); AXRole=$info.ControlType.ProgrammaticName; AXTitle=$info.Name; AXIdentifier=$info.AutomationId; AXEnabled=$info.IsEnabled; className=$info.ClassName; childCount=$kids.Count}
  $box=$info.BoundingRectangle; if (!$box.IsEmpty) { $node.AXFrame=@{x=$box.X; y=$box.Y; width=$box.Width; height=$box.Height} }
  $pattern=$null
  if ($info.ClassName -match 'SysDateTimePick32') { $node.AXValue=[GarminWin]::GetDate([IntPtr]$info.NativeWindowHandle) }
  elseif ($el.TryGetCurrentPattern([System.Windows.Automation.SelectionPattern]::Pattern,[ref]$pattern)) {
    $node.AXValue=[string]($pattern.Current.GetSelection() | Select-Object -First 1 | ForEach-Object { $_.Current.Name })
  }
  elseif ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern,[ref]$pattern)) { $node.AXValue=$pattern.Current.Value }
  elseif ($el.TryGetCurrentPattern([System.Windows.Automation.RangeValuePattern]::Pattern,[ref]$pattern)) { $node.AXValue=$pattern.Current.Value }
  elseif ($el.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern,[ref]$pattern)) { $node.AXValue=[int]($pattern.Current.ToggleState -eq [System.Windows.Automation.ToggleState]::On) }
  if ($depth -lt $max -and $script:count -lt 5000) { $nodes=@(); for ($i=0; $i -lt $kids.Count -and $script:count -lt 5000; $i++) { $nodes += (tree $kids[$i] ($route + $i) ($depth+1) $max) }; $node.children=$nodes } elseif ($kids.Count) { $node.truncated=$true }; return $node
}
function run {
 output @{ok=$false; error='The command gave no answer'}
 try {
 switch ($a[0]) {
 'window-info' {
  $p=simulator; $permissions=@{screenRecording=$true; accessibility=$true}
  if (!$p) { output @{running=$false; permissions=$permissions; error='Connect IQ simulator is not running'}; break }
  $r=New-Object GarminWin+RECT; [void][GarminWin]::GetWindowRect($p.Watch,[ref]$r); $pt=New-Object GarminWin+POINT; [void][GarminWin]::ClientToScreen($p.Watch,[ref]$pt)
  $dpiX=[uint32]0; $dpiY=[uint32]0; if ([GarminWin]::GetDpiForMonitor([GarminWin]::MonitorFromWindow($p.Watch,2),0,[ref]$dpiX,[ref]$dpiY) -ne 0 -or $dpiX -eq 0) { throw 'Unable to determine simulator monitor DPI' }
  output @{running=$true; pid=$p.Id; title=[GarminWin]::Title($p.Watch); windowId=$p.Watch.ToInt64(); bounds=@{x=$r.Left; y=$r.Top; width=($r.Right-$r.Left); height=($r.Bottom-$r.Top)}; contentOffset=@{x=($pt.X-$r.Left); y=($pt.Y-$r.Top)}; scale=($dpiX/96.0); permissions=$permissions}
 }
 { $_ -in 'activate','raise' } { output (focusWindow (win)) }
 'capture' { $p=win; if ($p.Watch.ToInt64() -ne [long]$a[1]) { throw 'Simulator window changed' }; $r=New-Object GarminWin+RECT; [void][GarminWin]::GetWindowRect($p.Watch,[ref]$r); $s=[double]::Parse($a[3],[System.Globalization.CultureInfo]::InvariantCulture); $b=New-Object System.Drawing.Bitmap ([int](($r.Right-$r.Left)/$s)),([int](($r.Bottom-$r.Top)/$s)); $g=[System.Drawing.Graphics]::FromImage($b); try { $dc=$g.GetHdc(); try { if (![GarminWin]::PrintWindow($p.Watch,$dc,2)) { throw 'Unable to capture simulator window' } } finally { $g.ReleaseHdc($dc) }; $b.Save([string]$a[2],[System.Drawing.Imaging.ImageFormat]::Png) } finally { $g.Dispose(); $b.Dispose() }; output @{ok=$true} }
 'click' { $p=inputWindow; $x=[int](opt '--x' 0); $y=[int](opt '--y' 0); uncovered $p $x $y; [void][GarminWin]::SetCursorPos($x,$y); [GarminWin]::mouse_event(2,0,0,0,[UIntPtr]::Zero); try { Start-Sleep -Milliseconds ([int](opt '--hold-ms' 80)) } finally { [GarminWin]::mouse_event(4,0,0,0,[UIntPtr]::Zero) }; output @{ok=$true} }
 'drag' { $p=inputWindow; $x1=[int](opt '--x1' 0); $y1=[int](opt '--y1' 0); $x2=[int](opt '--x2' 0); $y2=[int](opt '--y2' 0); $duration=[Math]::Max(20,[int](opt '--duration-ms' 400)); uncovered $p $x1 $y1; uncovered $p $x2 $y2; [void][GarminWin]::SetCursorPos($x1,$y1); [GarminWin]::mouse_event(2,0,0,0,[UIntPtr]::Zero); try { for ($i=1;$i -le 20;$i++) { [void][GarminWin]::SetCursorPos([int]($x1+($x2-$x1)*$i/20),[int]($y1+($y2-$y1)*$i/20)); Start-Sleep -Milliseconds ([int]($duration/20)) } } finally { [GarminWin]::mouse_event(4,0,0,0,[UIntPtr]::Zero) }; output @{ok=$true} }
 'key' { [void](inputWindow); $v=[byte](opt '--code' 0); [GarminWin]::keybd_event($v,0,0,[UIntPtr]::Zero); try { Start-Sleep -Milliseconds ([int](opt '--hold-ms' 80)) } finally { [GarminWin]::keybd_event($v,0,2,[UIntPtr]::Zero) }; output @{ok=$true} }
 'menu-list' { $items=[GarminWin]::ListMenu((win).Watch); if (!$items.Count) { throw "The simulator's menu bar could not be read" }; output @{ok=$true; items=$items} }
 'menu' { $path=[string[]]@($a[2..($a.Count-1)]); if (![GarminWin]::PressMenu((win).Watch,$path)) { throw 'Unable to invoke menu item' }; output @{ok=$true; path=$path} }
 'dialogs' {
  $script:dialogs=New-Object System.Collections.ArrayList; $windows=appWindows (win)
  for ($i=0; $i -lt $windows.Count; $i++) { addDialogs $windows[$i] @($i) ($i -eq 0) }
  output @{ok=$true; windows=$script:dialogs}
 }
 'ui-tree' {
  $p=win; $script:count=0; $max=[Math]::Min(14,[Math]::Max(1,[int]$a[1])); $windows=appWindows $p; $nodes=@()
  for ($i=0; $i -lt $windows.Count; $i++) { $nodes += (tree $windows[$i] @($i) 1 $max) }
  output @{ok=$true; pid=$p.Id; tree=@{path=@(); AXRole='Application'; childCount=$windows.Count; children=$nodes}}
 }
 'ui-action' { $process=win; $el=elementAt $process $a[1]; switch ($a[2]) { 'focus' { $el.SetFocus() } 'select' { $el.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern).Select() } 'set' { $el.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).SetValue([string]$a[3]) } { $_ -in 'AXPress','AXConfirm' } { invokeElement $el } { $_ -in 'AXIncrement','AXDecrement' } { $p=$el.GetCurrentPattern([System.Windows.Automation.RangeValuePattern]::Pattern); $delta=$p.Current.SmallChange; if ($_ -eq 'AXDecrement') { $delta=-$delta }; $p.SetValue([Math]::Max($p.Current.Minimum,[Math]::Min($p.Current.Maximum,$p.Current.Value+$delta))) } 
  'choose' {
   $handle=[IntPtr]$el.Current.NativeWindowHandle; $combo=$el.Current.ControlType -eq [System.Windows.Automation.ControlType]::ComboBox
   $items=if ($combo) { @() } else { @((children $el) | Where-Object { $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::ListItem }) }
   $choices=if ($combo) { @([GarminWin]::ComboChoices($handle)) } else { @($items | ForEach-Object { $_.Current.Name }) }
   $index=[Array]::IndexOf([string[]]$choices,[string]$a[3])
   if ($index -lt 0) { output @{ok=$false; error="""$($a[3])"" is not one of the choices"; choices=$choices}; return }
   if ($combo) { [GarminWin]::ChooseCombo($handle,$index) } else { $items[$index].GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern).Select() }
  }
  'set-date' { $el.SetFocus(); if (![GarminWin]::SetDate([IntPtr]$el.Current.NativeWindowHandle,$a[3])) { throw 'The date could not be set' } }
  'close' {
   $handle=[IntPtr]$el.Current.NativeWindowHandle
   if ($handle -eq [IntPtr]::Zero -or $handle -eq $process.Watch) { throw 'Only a dialog can be closed; use terminate_simulator for the simulator itself' }
   if (![GarminWin]::PostMessage($handle,0x10,[UIntPtr]::Zero,[IntPtr]::Zero)) { throw 'The dialog could not be closed' }
  }
  default { throw 'Unsupported UI action' } }; output @{ok=$true} }
 'storage-close' {
  $p=win; $dialog=storageEditor $p
  if (!$dialog) { output @{ok=$true; alreadyClosed=$true}; break }
  $condition=New-Object System.Windows.Automation.PropertyCondition ([System.Windows.Automation.AutomationElement]::NameProperty),'Cancel'
  $button=$dialog.FindFirst([System.Windows.Automation.TreeScope]::Descendants,$condition)
  if (!$button) { throw 'Cancel button not found' }
  invokeElement $button
  for ($i=0; $i -lt 20; $i++) {
    Start-Sleep -Milliseconds 100
    if (!(storageEditor $p)) { output @{ok=$true; closed=$true}; break }
  }
  if ($i -eq 20) { throw 'Storage editor remained open after cancellation' }
 }
 'ocr' {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  [void][Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime]; [void][Windows.Graphics.Imaging.BitmapDecoder,Windows.Foundation,ContentType=WindowsRuntime]; [void][Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime]
  $file=awaitWinRT ([Windows.Storage.StorageFile]::GetFileFromPathAsync([IO.Path]::GetFullPath($a[1]))) ([Windows.Storage.StorageFile])
  $stream=awaitWinRT ($file.OpenReadAsync()) ([Windows.Storage.Streams.IRandomAccessStreamWithContentType])
  try {
    $decoder=awaitWinRT ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $bitmap=awaitWinRT ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
    try {
      $engine=[Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages(); if (!$engine) { throw 'Windows OCR language pack is unavailable' }
      $recognized=awaitWinRT ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult]); $lines=@()
      foreach ($line in $recognized.Lines) { if (!$line.Words.Count) { continue }; $left=($line.Words | ForEach-Object {$_.BoundingRect.X} | Measure-Object -Minimum).Minimum; $top=($line.Words | ForEach-Object {$_.BoundingRect.Y} | Measure-Object -Minimum).Minimum; $right=($line.Words | ForEach-Object {$_.BoundingRect.X+$_.BoundingRect.Width} | Measure-Object -Maximum).Maximum; $bottom=($line.Words | ForEach-Object {$_.BoundingRect.Y+$_.BoundingRect.Height} | Measure-Object -Maximum).Maximum; $lines += @{text=$line.Text; bounds=@{x=$left/$bitmap.PixelWidth; y=1-$bottom/$bitmap.PixelHeight; width=($right-$left)/$bitmap.PixelWidth; height=($bottom-$top)/$bitmap.PixelHeight}} }
      output @{ok=$true; lines=$lines}
    } finally { $bitmap.Dispose() }
  } finally { $stream.Dispose() }
 }
 'terminate' { $p=simulator; if (!$p) { output @{ok=$true; alreadyStopped=$true}; break }; if ($a -contains '--force') { $p.Kill() } else { [void][GarminWin]::PostMessage($p.Watch,0x10,[UIntPtr]::Zero,[IntPtr]::Zero) }; $stopped=$p.WaitForExit(8000); $result=@{ok=$stopped; terminated=$stopped; pid=$p.Id}; if (!$stopped) { $result.error='The simulator did not close within 8 seconds. A dialog may be open; force ends it without saving.' }; output $result }
 default { throw "Unsupported Windows bridge command: $($a[0])" }
 }
} catch { output @{ok=$false; error=$_.Exception.Message} }
}

if ($EncodedArgs -eq 'serve') {
  # Request {id, args, simulatorPath}, response {id, result}, each the base64 of UTF-8 JSON,
  # which no console code page can damage. Ends when its input ends.
  while ($null -ne ($line = [Console]::In.ReadLine())) {
    if (!$line) { continue }
    $request = $utf8.GetString([Convert]::FromBase64String($line)) | ConvertFrom-Json
    $a = @($request.args); $SimulatorPath = $request.simulatorPath
    $null = run
    $json = @{id=$request.id; result=$script:answer} | ConvertTo-Json -Depth 60 -Compress
    [Console]::Out.WriteLine([Convert]::ToBase64String($utf8.GetBytes($json))); [Console]::Out.Flush()
  }
} else {
  try { [Console]::OutputEncoding = $utf8 } catch { } # Fails without a console; plain ASCII still works.
  $a = @($utf8.GetString([Convert]::FromBase64String($EncodedArgs)) | ConvertFrom-Json)
  $null = run
  [Console]::Out.WriteLine(($script:answer | ConvertTo-Json -Depth 60 -Compress))
}
