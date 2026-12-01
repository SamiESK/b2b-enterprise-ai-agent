// QuickMindUIA.cs — native UI Automation helper for QuickMind (Windows).
//
// WHY THIS EXISTS
// QuickMind reads selected/field text from other apps via UI Automation. That
// used to be done by spawning powershell.exe with inline UIA scripts, which EDRs
// flag (Sysmon Event ID 1: "PowerShell Semicolon Command Chaining ..."). This
// helper does the SAME UIA work — using the exact same System.Windows.Automation
// API the PowerShell used — as a single, signed, first-party executable. No
// powershell.exe is spawned, so the PowerShell-tradecraft detection no longer
// matches.
//
// Built with the in-box .NET Framework 4.x compiler (csc.exe) — see
// scripts/build-uia-helper.js. No SDK or runtime to ship; every Windows 10/11
// has the .NET Framework 4 runtime and the UIAutomation assemblies in the GAC.
//
// Protocol: QuickMindUIA.exe <command> [args...]
//   Writes the result (UTF-8, no trailing newline) to stdout. Mirrors the
//   PowerShell behaviour: on "no result" or any error it simply writes nothing
//   (except `editable`, which writes "" to mean "unknown", matching the old script).
//
// Commands:
//   selected-text [maxChars=4000]  Selected text in the focused element.
//   field-context                  Up to 500 chars of text BEFORE the cursor.
//   field-value                    Focused field value (ValuePattern, else TextPattern doc).
//   editable                       "1" editable / "0" not / "" unknown.
//   line-indent                    Leading whitespace of the focused line (auto-indent).
//   ax-dump <target> [maxNodes=1500] [maxDepth=12]
//                                  Speaker-marker discovery: a window's UIA tree, then its
//                                  MSAA/IAccessible2 tree (HTML `class` per node), as two
//                                  JSON lines. <target> = hwnd | pid:<pid> | title regex.
//   speakers <target> [speakingRegex] [mutedRegex] [class1,class2] [participantRegex] [maxNodes] [maxDepth] [budgetMs] [participantKinds]
//                                  One JSON speaker sample {participants,speaking,muted,matched}.
//   speakers-watch <target> [intervalMs=800] [...same args as speakers]
//                                  One sample per line every intervalMs until stdin closes.
//   caps                           Capability tokens, one per line ("dpi-capture").

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Automation;
using System.Windows.Automation.Text; // TextPatternRangeEndpoint, TextUnit
using System.Xml;
using Accessibility; // IAccessible (MSAA) — focused-leaf editability for Chromium/Electron

// Opt the process into .NET Framework 4.7.2 semantics. A csc-built exe with NO
// target-framework moniker runs in .NET 4.0 "quirks" mode, where WinRT projection
// is DISABLED — so Type.GetType("…, ContentType=WindowsRuntime") returns null and
// the GSMTC media-pause/media-resume commands bail out (exit 3), which is why
// audio auto-pause silently did nothing even though the DLL was referenced. This
// attribute enables WinRT projection at runtime (PowerShell 5.1 was WinRT-aware for
// the same reason). Everything else the helper does works unchanged on 4.7.2.
[assembly: System.Runtime.Versioning.TargetFramework(".NETFramework,Version=v4.7.2")]

namespace QuickMind
{
    internal static class Program
    {
        private static int Main(string[] args)
        {
            Console.OutputEncoding = Encoding.UTF8;
            var o = Console.Out;
            if (args.Length < 1) return 2;

            try
            {
                switch (args[0])
                {
                    case "selected-text": return SelectedText(args, o);
                    case "field-context": return FieldContext(o);
                    case "field-value":   return FieldValue(o);
                    case "editable":      return Editable(o);
                    case "selection-rect": return SelectionRect(o);
                    case "caret-rect":    return CaretRect(o);
                    case "findtext-rect": return FindTextRect(args, o);
                    case "ia2-selrect":   return Ia2SelRect(args, o);
                    case "line-indent":   return LineIndent(o);
                    case "url":           return Url(args, o);
                    case "tabs":          return Tabs(args, o);
                    case "omnibox":       return Omnibox(args, o);
                    case "extract-windows": return ExtractWindows(args, o);
                    case "uwp-icon":      return UwpIcon(args, o);
                    case "capture-window":        return CaptureWindow(args, false);
                    case "capture-window-bottom": return CaptureWindow(args, true);
                    case "capture-screen":        return CaptureScreen(args);
                    case "stitch-images": return StitchImages(args);
                    case "activate-tab":  return ActivateTab(args);
                    case "media-pause":   return MediaPause(o);
                    case "media-resume":  return MediaResume(o);
                    case "ax-dump":       return AxDump(args, o);
                    case "speakers":      return Speakers(args, o);
                    case "speakers-watch": return SpeakersWatch(args, o);
                    // mic-users — the programs with an OPEN recording session on
                    // any microphone right now, from Windows' audio engine. One
                    // JSON line. mic-watch <ms> — the same, one line per tick
                    // until stdin closes. See MicUsers below.
                    case "mic-users":     o.Write(MicUsersLine(0)); o.Write("\n"); return 0;
                    case "mic-watch":     return MicWatch(args, o);
                    // caps — what this build of the helper can do, one token per
                    // line. "dpi-capture": capture-screen takes PHYSICAL pixels
                    // (and capture-window measures in them). An older helper
                    // answers nothing (unknown command), so the caller keeps
                    // sending DIP coordinates to it — no version skew between an
                    // app and a not-yet-rebuilt helper.
                    case "caps":          o.Write("dpi-capture\nmic-users\n"); return 0;
                    default:              return 2;
                }
            }
            catch
            {
                // Match the old PowerShell `catch {}` — emit nothing.
                return 0;
            }
        }

        // The TextPattern of the currently focused element, or null if unsupported.
        private static TextPattern FocusedText()
        {
            var el = AutomationElement.FocusedElement;
            if (el == null) return null;
            object p;
            return el.TryGetCurrentPattern(TextPattern.Pattern, out p) ? (TextPattern)p : null;
        }

        private static int SelectedText(string[] args, System.IO.TextWriter o)
        {
            int max = 4000;
            if (args.Length > 1) int.TryParse(args[1], out max);
            var tp = FocusedText();
            if (tp == null) return 0;
            var sel = tp.GetSelection();
            if (sel != null && sel.Length > 0) o.Write(sel[0].GetText(max));
            return 0;
        }

        private static int FieldContext(System.IO.TextWriter o)
        {
            var tp = FocusedText();
            if (tp == null) return 0;
            var sel = tp.GetSelection();
            if (sel != null && sel.Length > 0)
            {
                var before = tp.DocumentRange.Clone();
                before.MoveEndpointByRange(TextPatternRangeEndpoint.End, sel[0], TextPatternRangeEndpoint.Start);
                var text = before.GetText(8000);
                if (text.Length > 500) text = text.Substring(text.Length - 500);
                o.Write(text);
            }
            return 0;
        }

        private static int FieldValue(System.IO.TextWriter o)
        {
            var el = AutomationElement.FocusedElement;
            if (el == null) return 0;
            object vp;
            if (el.TryGetCurrentPattern(ValuePattern.Pattern, out vp))
            {
                o.Write(((ValuePattern)vp).Current.Value);
                return 0;
            }
            object tp;
            if (el.TryGetCurrentPattern(TextPattern.Pattern, out tp))
                o.Write(((TextPattern)tp).DocumentRange.GetText(8000));
            return 0;
        }

        private static int Editable(System.IO.TextWriter o)
        {
            try
            {
                bool editable = false;
                string diag = "";

                // Managed UIA's FocusedElement is too coarse for Chromium/Electron — it
                // returns the read-only page DOCUMENT, not the focused contenteditable, so
                // it can't tell Discord/Slack/Docs from a read-only article. Go through
                // MSAA instead: AccessibleObjectFromWindow(OBJID_CLIENT) makes Chromium
                // expose its tree, accFocus drills to the actually-focused leaf, and that
                // leaf's STATE_SYSTEM_READONLY bit is the editability signal we need.
                //
                // (An earlier version of this function also tried gating on whether the
                // focused element's OWN UIA TextPattern selection was non-degenerate — the
                // idea being that a compose box left focused while you select a read-only
                // message elsewhere shouldn't count. That signal turned out to be exactly
                // as unreliable as the FocusedElement problem above: it intermittently
                // reported no selection on genuinely-focused, genuinely-selected editable
                // fields — e.g. right after Ctrl+A — causing real Replace actions to
                // disappear. Removed; the role check below is what actually fixes the
                // false positive.)
                IntPtr fg = GetForegroundWindow();
                IntPtr focusHwnd = fg;
                if (fg != IntPtr.Zero)
                {
                    var gti = new GUITHREADINFO_E();
                    gti.cbSize = Marshal.SizeOf(typeof(GUITHREADINFO_E));
                    uint tid = GetWindowThreadProcessId(fg, IntPtr.Zero);
                    if (GetGUIThreadInfo(tid, ref gti) && gti.hwndFocus != IntPtr.Zero)
                        focusHwnd = gti.hwndFocus;
                }

                if (focusHwnd != IntPtr.Zero)
                {
                    Guid iid = new Guid("618736E0-3C3D-11CF-810C-00AA00389B71"); // IID_IAccessible
                    object accObj;
                    int hr = AccessibleObjectFromWindow(focusHwnd, 0xFFFFFFFC /*OBJID_CLIENT*/, ref iid, out accObj);
                    if (hr == 0 && accObj is IAccessible)
                    {
                        var leaf = (IAccessible)accObj;
                        object focus = null;
                        try { focus = leaf.accFocus; } catch { }
                        bool foundFocus = focus != null; // was anything actually focused?
                        int guard = 0;
                        while (focus is IAccessible && guard++ < 24)
                        {
                            leaf = (IAccessible)focus;
                            focus = null;
                            try { focus = leaf.accFocus; } catch { }
                        }
                        // After the loop: focus is null (leaf IS the focused object →
                        // CHILDID_SELF) or a simple-child id (int) of `leaf`.
                        object childId = (focus == null || focus is IAccessible) ? (object)0 : focus;
                        int state = 0, role = -1;
                        try { state = Convert.ToInt32(leaf.get_accState(childId)); } catch { }
                        try { role = Convert.ToInt32(leaf.get_accRole(childId)); } catch { }
                        bool readOnly  = (state & 0x40) != 0;        // STATE_SYSTEM_READONLY
                        bool focusable = (state & 0x00100000) != 0;  // STATE_SYSTEM_FOCUSABLE
                        // STATE_SYSTEM_READONLY is only meaningful on text-bearing roles —
                        // Chromium sets it on static articles/documents and clears it on
                        // contenteditable, but the flag is simply never SET on non-text
                        // roles (grouping, pane, toolbar, button, ...) either. Checking
                        // "!readOnly" alone without also requiring a text-like role treated
                        // ANY focused, focusable non-text container as editable — e.g. a
                        // plain ROLE_SYSTEM_GROUPING wrapper around a read-only web page,
                        // which is exactly the false positive QuickDot was showing Replace
                        // on. Require the leaf itself to plausibly BE text content:
                        // ROLE_SYSTEM_TEXT(42), ROLE_SYSTEM_DOCUMENT(15, contenteditable
                        // pages), or ROLE_SYSTEM_COMBOBOX(46, has an editable text part).
                        bool roleIsTextLike = role == 15 || role == 42 || role == 46;
                        if (foundFocus && !readOnly && roleIsTextLike) editable = true;
                        diag = "msaa role=" + role + " state=0x" + state.ToString("X") + " ro=" + readOnly + " foc=" + focusable;
                    }
                    else diag = "msaa hr=" + hr;
                }

                // Native fallback (Win32 edits, native apps where MSAA didn't decide):
                // managed UIA non-read-only ValuePattern / Edit control type.
                if (!editable)
                {
                    try
                    {
                        var el = AutomationElement.FocusedElement;
                        if (el != null)
                        {
                            object vp;
                            if (el.TryGetCurrentPattern(ValuePattern.Pattern, out vp) && !((ValuePattern)vp).Current.IsReadOnly) editable = true;
                            if (el.Current.ControlType == ControlType.Edit) editable = true;
                        }
                    }
                    catch { }
                }

                try { Console.Error.WriteLine(diag + " -> " + (editable ? "1" : "0")); } catch { }
                o.Write(editable ? "1" : "0");
            }
            catch { o.Write(""); }
            return 0;
        }

        // selection-rect — bounding rectangle of the LAST visual line of the current
        // text selection, in physical screen pixels: "left,top,width,height". The
        // caller places the QuickDot at (left+width, top+height/2) — the end of the
        // last line, vertically centered. Pure text geometry — NO cursor/mouse.
        //   1) FOCUSED element's TextPattern selection (Chrome articles, Word, VS Code,
        //      editable fields — the element that has focus owns the selection).
        //   2) Foreground window's DOCUMENT elements. In read-only Chromium/Electron
        //      content (Slack, new Outlook) focus stays on a container/list, but the
        //      selection lives on the page DOCUMENT — the same place Canvas reads it.
        //      Scan every Document for one with a non-empty TextPattern selection.
        private static int SelectionRect(System.IO.TextWriter o)
        {
            string rect = _selRect(FocusedText());
            string src = "focused-sel";
            if (rect == null)
            {
                try
                {
                    var root = AutomationElement.FromHandle(GetForegroundWindow());
                    if (root != null)
                    {
                        var docCond = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Document);
                        var docs = root.FindAll(TreeScope.Descendants, docCond);
                        for (int i = 0; i < docs.Count && rect == null; i++)
                        {
                            object tpo;
                            if (docs[i].TryGetCurrentPattern(TextPattern.Pattern, out tpo))
                            {
                                var r = _selRect((TextPattern)tpo);
                                if (r != null) { rect = r; src = "document"; }
                            }
                        }
                    }
                }
                catch { }
            }
            try { Console.Error.WriteLine("selrect " + (rect != null ? src + " " + rect : "none")); } catch { }
            if (rect != null) o.Write(rect);
            return 0;
        }

        // findtext-rect <base64-tail> [x y] — locate the END of the highlighted text by
        // SEARCHING the document layout for it (TextPattern.FindText). We search the
        // FOCUSED element's document and the foreground window's Document element. Used
        // where GetSelection is unavailable (Electron read-only chat). The caller passes
        // the tail (~last chars) of the selected text (base64); we return the rect of its
        // LAST CHARACTER.
        //
        // WHICH OCCURRENCE. Chats repeat themselves: a double-clicked word, a name, "sounds
        // good". Taking the last occurrence in the document put the dot on a different
        // message further down ("sometimes it'll be in the middle of the screen", 2026-10-29;
        // scripts/quickdot-place-probe.js measured 374px off for a double-clicked word that
        // the last message repeated). Given the gesture's point (x y, physical px: where the
        // double-click landed, where the drag ended), every occurrence is measured and the
        // one nearest that point wins. Without a point, the last occurrence, as before.
        private static int FindTextRect(string[] args, System.IO.TextWriter o)
        {
            if (args.Length < 2) return 0;
            string tail;
            try { tail = Encoding.UTF8.GetString(Convert.FromBase64String(args[1])); } catch { return 0; }
            if (tail == null) return 0;
            tail = tail.Trim();
            if (tail.Length == 0) return 0;
            System.Windows.Point? near = null;
            double nx, ny;
            if (args.Length >= 4
                && double.TryParse(args[2], NumberStyles.Float, CultureInfo.InvariantCulture, out nx)
                && double.TryParse(args[3], NumberStyles.Float, CultureInfo.InvariantCulture, out ny))
                near = new System.Windows.Point(nx, ny);

            // Build search candidates, longest→shortest. The clipboard text and the
            // document's accessibility text can differ by a stray space / format char
            // (Slack/Discord wrap rich content), so FindText on the full tail misses
            // even though the text is visually selected. Searching the LAST visual
            // line — then progressively shorter, still-unique suffixes of it — lands a
            // match; GetBoundingRectangles()[last] is then the end-of-selection line.
            string lastLine = tail;
            int nl = tail.LastIndexOfAny(new char[] { '\n', '\r' });
            if (nl >= 0 && nl + 1 < tail.Length) lastLine = tail.Substring(nl + 1).Trim();
            var cands = new List<string>();
            foreach (int len in new int[] { lastLine.Length, 48, 32, 20 })
            {
                if (len >= 8 && len <= lastLine.Length)
                {
                    string c = lastLine.Substring(lastLine.Length - len).Trim();
                    if (c.Length >= 8 && !cands.Contains(c)) cands.Add(c);
                }
            }
            if (cands.Count == 0) cands.Add(lastLine.Length > 0 ? lastLine : tail);

            string rect = null, matched = null, how = null;
            int tpTried = 0;
            try
            {
                // 1) Walk up from the FOCUSED element looking for a TextPattern provider
                //    (no cursor — the selection lives in whatever currently has focus).
                var el = AutomationElement.FocusedElement;
                for (int i = 0; i < 6 && el != null && rect == null; i++)
                {
                    object tpo;
                    if (el.TryGetCurrentPattern(TextPattern.Pattern, out tpo))
                    {
                        tpTried++;
                        rect = _findTailRect((TextPattern)tpo, cands, near, ref matched, ref how);
                    }
                    el = TreeWalker.RawViewWalker.GetParent(el);
                }
                // 2) Fallback: the focused chain may expose no TextPattern (e.g. new
                // Outlook's message body). Search the foreground window's Document element
                // directly — its DocumentRange spans the whole body.
                if (rect == null)
                {
                    var root = AutomationElement.FromHandle(GetForegroundWindow());
                    if (root != null)
                    {
                        var docCond = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Document);
                        var doc = root.FindFirst(TreeScope.Descendants, docCond);
                        object tpo;
                        if (doc != null && doc.TryGetCurrentPattern(TextPattern.Pattern, out tpo))
                        {
                            tpTried++;
                            rect = _findTailRect((TextPattern)tpo, cands, near, ref matched, ref how);
                        }
                    }
                }
            }
            catch { }
            try { Console.Error.WriteLine("findtext " + (rect != null ? rect + " match=\"" + matched.Substring(0, Math.Min(20, matched.Length)) + "\" " + how : "none") + " cands=" + cands.Count + " tp=" + tpTried); } catch { }
            if (rect != null) o.Write(rect);
            return 0;
        }

        // How many occurrences of one candidate are measured before giving up on the
        // rest: a short word in a long chat can match hundreds of times.
        private const int MaxOccurrences = 60;

        // Search a TextPattern's document for any candidate (longest first) and return
        // the screen rect of the LAST CHARACTER of the chosen occurrence
        // ("left,top,width,height", physical px), or null. With `near`, the occurrence
        // nearest that point; without, the last one. Sets `matched` and `how`.
        [System.Runtime.ExceptionServices.HandleProcessCorruptedStateExceptions, System.Security.SecurityCritical]
        private static string _findTailRect(TextPattern tp, List<string> cands, System.Windows.Point? near, ref string matched, ref string how)
        {
            var docRange = tp.DocumentRange;
            foreach (var cand in cands)
            {
                try
                {
                    TextPatternRange best = null;
                    int seen = 0;
                    if (near == null)
                    {
                        best = docRange.FindText(cand, true, false); // backward=true → last occurrence
                        if (best != null) seen = 1;
                    }
                    else
                    {
                        // Every occurrence, front to back: search the rest of the document
                        // after each match.
                        double bestD = double.MaxValue;
                        var rest = docRange.Clone();
                        while (seen < MaxOccurrences)
                        {
                            var hit = rest.FindText(cand, false, false);
                            if (hit == null) break;
                            seen++;
                            double d = _distance(hit.GetBoundingRectangles(), near.Value);
                            if (d < bestD) { bestD = d; best = hit; }
                            rest.MoveEndpointByRange(TextPatternRangeEndpoint.Start, hit, TextPatternRangeEndpoint.End);
                            if (rest.CompareEndpoints(TextPatternRangeEndpoint.Start, rest, TextPatternRangeEndpoint.End) >= 0) break;
                        }
                    }
                    if (best == null) continue;
                    var r = _endGlyphRect(best);
                    string h = "endglyph";
                    if (r == null) { r = _lastSolidRect(best.GetBoundingRectangles()); h = "lastline"; }
                    if (r == null) continue;
                    matched = cand;
                    how = (near == null ? "last" : "nearest") + " of " + seen + " " + h;
                    return string.Format(CultureInfo.InvariantCulture, "{0},{1},{2},{3}",
                        (int)Math.Round(r.Value.Left), (int)Math.Round(r.Value.Top),
                        (int)Math.Round(r.Value.Width), (int)Math.Round(r.Value.Height));
                }
                catch { }
            }
            return null;
        }

        // Distance from a point to the nearest of a range's line boxes (0 inside one).
        private static double _distance(System.Windows.Rect[] rects, System.Windows.Point p)
        {
            double best = double.MaxValue;
            if (rects == null) return best;
            foreach (var r in rects)
            {
                if (r.Width < 1 || r.Height < 1) continue;
                double dx = p.X < r.Left ? r.Left - p.X : (p.X > r.Right ? p.X - r.Right : 0);
                double dy = p.Y < r.Top ? r.Top - p.Y : (p.Y > r.Bottom ? p.Y - r.Bottom : 0);
                double d = Math.Sqrt(dx * dx + dy * dy);
                if (d < best) best = d;
            }
            return best;
        }

        // The box of a range's LAST CHARACTER: collapse a copy to its End endpoint and
        // enclose the glyph before it. The whole range's boxes are not enough: Chromium
        // can return a box for the rest of the text run (the dot landed 50-60px past
        // the end of a found phrase), or only the FIRST line of a range that spans
        // several block elements. Null when the provider cannot say.
        [System.Runtime.ExceptionServices.HandleProcessCorruptedStateExceptions, System.Security.SecurityCritical]
        private static System.Windows.Rect? _endGlyphRect(TextPatternRange range)
        {
            try
            {
                var endRange = range.Clone();
                endRange.MoveEndpointByRange(TextPatternRangeEndpoint.Start, endRange, TextPatternRangeEndpoint.End);
                endRange.MoveEndpointByUnit(TextPatternRangeEndpoint.Start, TextUnit.Character, -1);
                return _lastSolidRect(endRange.GetBoundingRectangles());
            }
            catch { return null; }
        }

        // ia2-selrect — selection END rect via IAccessible2, the API screen readers use,
        // which Chromium (and every Electron app: Slack, Discord, Teams) implements fully.
        // NO cursor: start from the FOCUSED leaf. Position comes purely from the text
        // selection, never the mouse.
        //
        // FOLLOW THE END DOWN. In Chromium every element's IAccessibleText is HYPERTEXT:
        // a child element is one embedded-object character (U+FFFC) in its parent's text.
        // A chat message is a container with a name and a paragraph in it, so its
        // selection reads "1..2" — the paragraph's own character — and that character's
        // box is the whole paragraph (the dot landed at the paragraph's end, or nowhere:
        // "ia2 sel=1..2 usedOff=-1"). So: from the object that owns the whole selection
        // (else the focused one, whose children may hold it), follow the selection's
        // END through embedded objects (IAccessibleHypertext) to the text that holds
        // the last selected CHARACTER, and measure that (2026-10-29,
        // scripts/quickdot-place-probe.js: exact, where it had been 50-60px off).
        //
        // ASK AGAIN WHILE CHROMIUM IS STILL BUILDING. An app builds its accessibility
        // tree only once something asks, and the box of a single character only once
        // something asks for one (get_characterExtents turns on its inline text boxes),
        // both asynchronously. The first selection after the app starts found an empty
        // document ("ia2 no-selection (nodes=1)"), and the next one boxes for some
        // characters and none for the last few (the dot 48px short). So when the tree
        // looks unbuilt, or a real character at the end has no box yet, the probe asks
        // again a little later, up to Ia2Attempts times.
        private const int Ia2Attempts = 5;
        private const int Ia2RetryMs = 120;
        private const int RoleSystemDocument = 0x0F;    // MSAA ROLE_SYSTEM_DOCUMENT

        private static int Ia2SelRect(string[] args, System.IO.TextWriter o)
        {
            string rect = null, diag = "ia2";
            for (int attempt = 1; attempt <= Ia2Attempts; attempt++)
            {
                if (attempt > 1) System.Threading.Thread.Sleep(Ia2RetryMs);
                bool cold;
                rect = _ia2Once(out diag, out cold);
                if (attempt > 1) diag += " attempt=" + attempt;
                if (!cold) break;
            }
            try { Console.Error.WriteLine(diag + " -> " + (rect ?? "null")); } catch { }
            if (rect != null) o.Write(rect);
            return 0;
        }

        // One look. `cold`: the answer may only be missing because the app is still
        // building (an empty document, or a real character at the end without a box).
        [System.Runtime.ExceptionServices.HandleProcessCorruptedStateExceptions, System.Security.SecurityCritical]
        private static string _ia2Once(out string diag, out bool cold)
        {
            string rect = null;
            diag = "ia2"; cold = false;
            try
            {
                Accessibility.IAccessible acc = _focusedLeaf();
                if (acc == null) { diag = "ia2 no-focus"; return null; }

                // Walk UP to the document and keep the object reporting the LARGEST
                // selection: the one that owns the whole selection. All the way up: the
                // focus can stay in the message box while the selection is in the
                // conversation, and only their common ancestors report it.
                IAccessibleHypertext top = null, focused = null;
                int bestLen = -1, levels = 0;
                bool document = false;          // a web document with something in it
                var walk = new System.Text.StringBuilder();
                object cur = acc;
                for (; levels < 64 && cur is Accessibility.IAccessible; levels++)
                {
                    int role = -1, links = -1, selLen = -1;
                    try { role = Convert.ToInt32(((Accessibility.IAccessible)cur).get_accRole(0)); } catch { }
                    var ht = _hypertextOf(cur);
                    if (ht != null)
                    {
                        if (focused == null) focused = ht;
                        int n, s, e;
                        if (ht.get_nHyperlinks(out links) != 0) links = -1;
                        if (ht.get_nSelections(out n) == 0 && n > 0 && ht.get_selection(0, out s, out e) == 0)
                        {
                            selLen = Math.Abs(e - s);
                            if (selLen > bestLen) { bestLen = selLen; top = ht; }
                        }
                    }
                    if (role == RoleSystemDocument && links > 0) document = true;
                    walk.Append(' ').Append(role).Append(':').Append(links).Append('/').Append(selLen);
                    object parent = null;
                    try { parent = ((Accessibility.IAccessible)cur).accParent; } catch { }
                    cur = parent;
                }

                IAccessibleHypertext leaf = null;
                int end = -1, nodes = 0;
                string from = "none";
                if (top != null && _selectionEndLeaf(top, 0, ref nodes, out leaf, out end)) from = "selection";
                else if (focused != null && _selectionEndLeaf(focused, 0, ref nodes, out leaf, out end)) from = "focused";

                if (leaf == null)
                {
                    // An app that speaks IAccessible2 with no web document above the
                    // focus (or an empty one) has not built its tree yet. Without IA2
                    // at all (a native app) there is nothing to wait for.
                    cold = focused != null && !document;
                    diag = "ia2 no-selection (nodes=" + nodes + " levels=" + levels + " walk=" + walk.ToString().Trim() + ")";
                    return null;
                }

                // The last REAL glyph with a plausible box, stepping back from the end.
                // coordType 0 = IA2_COORDTYPE_SCREEN_RELATIVE. Chromium returns 0x0 at the
                // end-of-text offset; an embedded object's box is its whole element,
                // never a letter. Whitespace may have no box (a line break); a letter
                // without one is a layout not sent yet.
                int used = -1, cx = 0, cy = 0, cw = 0, ch = 0, unboxed = 0;
                for (int off = end - 1; off >= Math.Max(0, end - 12); off--)
                {
                    string g;
                    bool gotText = leaf.get_text(off, off + 1, out g) == 0;
                    if (gotText && g == "\uFFFC") continue;
                    int tx, ty, tw, th;
                    if (leaf.get_characterExtents(off, 0, out tx, out ty, out tw, out th) == 0
                        && th > 0 && _plausibleCharRect(tw, th))
                    { used = off; cx = tx; cy = ty; cw = tw; ch = th; break; }
                    if (!gotText || string.IsNullOrEmpty(g) || !char.IsWhiteSpace(g[0])) unboxed++;
                }
                cold = unboxed > 0;
                if (used >= 0)
                    rect = string.Format(CultureInfo.InvariantCulture, "{0},{1},{2},{3}", cx, cy, cw, ch);
                diag = "ia2 from=" + from + " end=" + end + " usedOff=" + used + " ext=" + cw + "x" + ch + " nodes=" + nodes + " levels=" + levels + (unboxed > 0 ? " unboxed=" + unboxed : "");
            }
            catch (Exception ex) { diag = "ia2 err " + ex.Message; }
            return rect;
        }

        // An accessible's IAccessibleHypertext, through IAccessible2's service.
        private static IAccessibleHypertext _hypertextOf(object acc)
        {
            var sp = acc as IServiceProviderCom;
            if (sp == null) return null;
            Guid svc = new Guid("E89F726E-C4F4-4c19-BB19-B647D7FA8478");     // IAccessible2 service
            Guid iid = new Guid("6B4F8BBF-F1F2-418a-B35E-A195BC4103B9");     // IAccessibleHypertext
            IntPtr p;
            if (sp.QueryService(ref svc, ref iid, out p) != 0 || p == IntPtr.Zero) return null;
            try { return Marshal.GetObjectForIUnknown(p) as IAccessibleHypertext; }
            finally { Marshal.Release(p); }
        }

        // The child element behind embedded object `index` of `ht`, as hypertext.
        private static IAccessibleHypertext _childAt(IAccessibleHypertext ht, int linkIndex)
        {
            object link;
            if (linkIndex < 0 || ht.get_hyperlink(linkIndex, out link) != 0 || link == null) return null;
            return link as IAccessibleHypertext;
        }

        // How many objects one search may visit: a chat's whole history is a big tree.
        private const int MaxIa2Nodes = 400;

        // From `ht`, find the text object holding the LAST selected character and the
        // offset just past it. If `ht` reports a selection, follow its end down while
        // the last selected character is an embedded object (a child element): into the
        // child's own selection, or, selected whole, to the child's last character. If
        // it reports none, the selection may sit inside one of its children: search them,
        // last first (the end of a selection that spans several is in the last one).
        [System.Runtime.ExceptionServices.HandleProcessCorruptedStateExceptions, System.Security.SecurityCritical]
        private static bool _selectionEndLeaf(IAccessibleHypertext ht, int depth, ref int nodes, out IAccessibleHypertext leaf, out int end)
        {
            leaf = null; end = -1;
            if (ht == null || depth > 16 || ++nodes > MaxIa2Nodes) return false;
            try
            {
                int n, s, e;
                if (ht.get_nSelections(out n) == 0 && n > 0 && ht.get_selection(0, out s, out e) == 0 && e != s)
                {
                    if (e < s) { int t = s; s = e; e = t; }
                    return _endFrom(ht, e, depth, ref nodes, out leaf, out end);
                }
                int links;
                if (ht.get_nHyperlinks(out links) == 0)
                {
                    for (int i = Math.Min(links, MaxIa2Nodes) - 1; i >= 0; i--)
                    {
                        if (_selectionEndLeaf(_childAt(ht, i), depth + 1, ref nodes, out leaf, out end)) return true;
                        if (nodes > MaxIa2Nodes) break;
                    }
                }
            }
            catch { }
            leaf = null; end = -1;
            return false;
        }

        // `e` is just past the last selected character of `ht`. If that character is an
        // embedded object, the end is inside (or at the end of) that child: go down.
        [System.Runtime.ExceptionServices.HandleProcessCorruptedStateExceptions, System.Security.SecurityCritical]
        private static bool _endFrom(IAccessibleHypertext ht, int e, int depth, ref int nodes, out IAccessibleHypertext leaf, out int end)
        {
            leaf = ht; end = e;
            try
            {
                string last;
                if (e <= 0 || ht.get_text(e - 1, e, out last) != 0 || last != "\uFFFC") return true;
                int li;
                if (ht.get_hyperlinkIndex(e - 1, out li) != 0) return true;
                var child = _childAt(ht, li);
                if (child == null || depth > 64 || ++nodes > MaxIa2Nodes) return true;
                // The child's own selection holds the end, when it reports one…
                int n, cs, ce;
                if (child.get_nSelections(out n) == 0 && n > 0 && child.get_selection(0, out cs, out ce) == 0 && ce != cs)
                    return _endFrom(child, Math.Max(cs, ce), depth + 1, ref nodes, out leaf, out end);
                // …else the child is selected whole: the end is its last character.
                int nc;
                if (child.get_nCharacters(out nc) == 0 && nc > 0)
                    return _endFrom(child, nc, depth + 1, ref nodes, out leaf, out end);
            }
            catch { }
            leaf = ht; end = e;
            return true;
        }

        // The currently focused accessible LEAF (no cursor) via MSAA: the foreground
        // window's focused HWND → AccessibleObjectFromWindow(OBJID_CLIENT) → drill through
        // accFocus to the deepest focused object. Mirrors the walk in Editable. This is
        // where the text selection lives in Chromium/Electron, so positioning never needs
        // the mouse. Returns null if nothing is focused / MSAA can't be reached.
        private static Accessibility.IAccessible _focusedLeaf()
        {
            try
            {
                IntPtr fg = GetForegroundWindow();
                if (fg == IntPtr.Zero) return null;
                IntPtr focusHwnd = fg;
                var gti = new GUITHREADINFO_E();
                gti.cbSize = Marshal.SizeOf(typeof(GUITHREADINFO_E));
                uint tid = GetWindowThreadProcessId(fg, IntPtr.Zero);
                if (GetGUIThreadInfo(tid, ref gti) && gti.hwndFocus != IntPtr.Zero) focusHwnd = gti.hwndFocus;

                Guid iid = new Guid("618736E0-3C3D-11CF-810C-00AA00389B71"); // IID_IAccessible
                object accObj;
                int hr = AccessibleObjectFromWindow(focusHwnd, 0xFFFFFFFC /*OBJID_CLIENT*/, ref iid, out accObj);
                if (hr != 0 || !(accObj is Accessibility.IAccessible)) return null;
                var leaf = (Accessibility.IAccessible)accObj;
                object focus = null;
                try { focus = leaf.accFocus; } catch { }
                int guard = 0;
                while (focus is Accessibility.IAccessible && guard++ < 24)
                {
                    leaf = (Accessibility.IAccessible)focus;
                    focus = null;
                    try { focus = leaf.accFocus; } catch { }
                }
                return leaf;
            }
            catch { return null; }
        }

        // A single character's screen box is small. Reject implausibly large boxes —
        // Chromium returns the whole line/paragraph rect (not one glyph) when text
        // layout is cold, which would misplace the dot at the line end. Thresholds are
        // generous so high-DPI displays and large fonts (a glyph is ~100px even at 300%)
        // still pass; no real single character approaches 250px wide / 200px tall.
        private static bool _plausibleCharRect(int w, int h)
        {
            return w > 0 && h > 0 && w <= 250 && h <= 200;
        }

        // The LAST rect in document order with a real text-line area (skips degenerate
        // 0/1px artifacts some providers append). A genuine line is several px wide and
        // ≥4px tall; this rejects the 1×1 collapsed rects that misplace the dot.
        private static System.Windows.Rect? _lastSolidRect(System.Windows.Rect[] rects)
        {
            if (rects == null) return null;
            for (int i = rects.Length - 1; i >= 0; i--)
                if (rects[i].Width >= 2 && rects[i].Height >= 4) return rects[i];
            return null;
        }

        // "left,top,width,height" of the LAST visual line of tp's selection (physical
        // px), or null when there's no usable selection.
        //
        // Catches corrupted-state exceptions: Chromium's text ranges have crashed the
        // managed UIA client in here (an AccessViolationException out of GetText, which
        // an ordinary catch does not stop), and that took the whole helper down before
        // the documents scan or the caller's other probes could answer.
        [System.Runtime.ExceptionServices.HandleProcessCorruptedStateExceptions, System.Security.SecurityCritical]
        private static string _selRect(TextPattern tp)
        {
            if (tp == null) return null;
            try
            {
                var sel = tp.GetSelection();
                if (sel == null || sel.Length == 0) return null;
                // Reject a DEGENERATE/collapsed range (no actual selected text). Chromium
                // read-only content hands back an empty range pinned at the element's left
                // edge, which would plant the dot at the start of the line. Only a range
                // with real text is a real visual selection. Compared by endpoints, not by
                // reading its text: GetText on a Chromium chat page threw an
                // AccessViolationException and killed the helper (2026-10-29,
                // scripts/quickdot-place-probe.js), so selection-rect never answered there.
                if (sel[0].CompareEndpoints(TextPatternRangeEndpoint.Start, sel[0], TextPatternRangeEndpoint.End) >= 0) return null;

                // Get the rect of the END of the selection. Don't trust
                // GetBoundingRectangles() of the whole selection: when a selection spans
                // MULTIPLE block elements (e.g. rendered-markdown paragraphs on claude.ai),
                // Chromium returns the ANCHOR/first line's rect — not per-line rects — so
                // _lastSolidRect picked the FIRST line and the dot landed ABOVE the real
                // end. Instead clone the range, collapse it to its End endpoint, then
                // enclose the final glyph and read THAT rect — the true last line, however
                // the provider reports the whole range.
                string how = "endglyph";
                System.Windows.Rect? r = _endGlyphRect(sel[0]);
                // Fallback: last solid rect of the whole-range rectangles (one per visual
                // line for a simple wrapped selection; skips degenerate 0/1px artifacts).
                if (r == null) { r = _lastSolidRect(sel[0].GetBoundingRectangles()); how = "lastline"; }
                if (r == null) return null;
                try { Console.Error.WriteLine("selrect-dbg how=" + how + " top=" + (int)r.Value.Top + " left=" + (int)r.Value.Left); } catch { }
                return string.Format(CultureInfo.InvariantCulture, "{0},{1},{2},{3}",
                    (int)Math.Round(r.Value.Left), (int)Math.Round(r.Value.Top),
                    (int)Math.Round(r.Value.Width), (int)Math.Round(r.Value.Height));
            }
            catch { return null; }
        }

        // caret-rect — the focused window's caret rectangle in physical screen pixels:
        // "left,top,width,height". The caret sits at the active end of a selection, so
        // this is the fallback for apps (Chromium/Electron text fields like Discord)
        // whose selection geometry UIA can't read. Empty when there's no caret.
        private static int CaretRect(System.IO.TextWriter o)
        {
            try
            {
                IntPtr fg = GetForegroundWindow();
                if (fg == IntPtr.Zero) return 0;
                var gti = new GUITHREADINFO_E();
                gti.cbSize = Marshal.SizeOf(typeof(GUITHREADINFO_E));
                uint tid = GetWindowThreadProcessId(fg, IntPtr.Zero);
                if (!GetGUIThreadInfo(tid, ref gti)) return 0;
                if (gti.rcLeft == 0 && gti.rcTop == 0 && gti.rcRight == 0 && gti.rcBottom == 0) return 0;
                IntPtr caretWnd = gti.hwndCaret != IntPtr.Zero ? gti.hwndCaret
                                 : (gti.hwndFocus != IntPtr.Zero ? gti.hwndFocus : fg);
                var tl = new POINT { X = gti.rcLeft, Y = gti.rcTop };
                var br = new POINT { X = gti.rcRight, Y = gti.rcBottom };
                ClientToScreen(caretWnd, ref tl);
                ClientToScreen(caretWnd, ref br);
                int h = br.Y - tl.Y;
                if (h <= 0) return 0;
                o.Write(string.Format(CultureInfo.InvariantCulture, "{0},{1},{2},{3}",
                    tl.X, tl.Y, Math.Max(0, br.X - tl.X), h));
            }
            catch { }
            return 0;
        }

        private static int LineIndent(System.IO.TextWriter o)
        {
            var tp = FocusedText();
            if (tp == null) return 0;
            var sel = tp.GetSelection();
            if (sel != null && sel.Length > 0)
            {
                var lineRange = sel[0].Clone();
                lineRange.ExpandToEnclosingUnit(TextUnit.Line);
                var lineText = lineRange.GetText(-1);
                // Leading whitespace of the first line (matches the old PS -replace).
                var leading = Regex.Replace(lineText, "^([ \\t]*).*", "$1");
                o.Write(leading);
            }
            return 0;
        }

        // url <hwnd> — read a browser's address-bar URL (Chrome/Edge/Firefox).
        // Matches pdfExtract._getUrlWin and the favicon omnibox read.
        //
        // THE ADDRESS BAR ONLY. This used to FindAll(Descendants) over the whole
        // window — every Edit in the web page included — which (a) took seconds
        // on a heavy page (Gmail, Docs) and (b) accepted any field whose id
        // contained "address", so a page's <input id="web-address"> holding a URL
        // could be returned as the tab's address. FindAddressBar walks the
        // browser's own UI and never enters web content. A value shown without a
        // scheme (Chrome/Edge hide "https://" by default, Firefox trims it too)
        // is returned with https:// added — it was rejected before, so the read
        // usually came back empty.
        private static int Url(string[] args, System.IO.TextWriter o)
        {
            if (args.Length < 2) return 0;
            long h;
            if (!long.TryParse(args[1], out h)) return 0;
            var root = AutomationElement.FromHandle(new IntPtr(h));
            if (root == null) return 0;
            var bar = FindAddressBar(root, false) ?? FindAddressBar(root, true);
            if (bar == null) return 0;
            string val = "";
            try
            {
                object vp;
                if (bar.TryGetCurrentPattern(ValuePattern.Pattern, out vp)) val = ((ValuePattern)vp).Current.Value ?? "";
            }
            catch { return 0; }
            val = val.Trim();
            if (Regex.IsMatch(val, "^(https?|file)://", RegexOptions.IgnoreCase)) { o.Write(val); return 0; }
            // A bare host[/path] — never a search phrase (no spaces; has a dot, or is localhost).
            if (val.Length > 3 && !Regex.IsMatch(val, "\\s")
                && Regex.IsMatch(val, "^(localhost(:\\d+)?|[\\w-]+(\\.[\\w-]+)+)(:\\d+)?([/?#]|$)", RegexOptions.IgnoreCase))
            {
                o.Write("https://" + val);
            }
            return 0;
        }

        // The browser's own address bar, found WITHOUT entering web content:
        // breadth-first over the control view, skipping every Document subtree
        // (that is the page), bounded in depth and nodes so a strange window can
        // never stall the read.
        //   Chromium (Chrome/Edge/Brave/Vivaldi/Opera): ClassName "OmniboxViewViews"
        //   Firefox: AutomationId "urlbar-input"; older Chromium: AutomationId "omnibox"
        // firefoxPass: a second walk for browsers whose OWN UI is exposed as a
        // Document (Firefox's browser.xhtml can be): Documents are entered, but
        // the ONLY thing accepted is Firefox's address-bar id "urlbar-input" — a
        // web page's own fields can never qualify in either pass.
        private static AutomationElement FindAddressBar(AutomationElement root, bool firefoxPass = false)
        {
            var walker = TreeWalker.ControlViewWalker;
            var queue = new Queue<KeyValuePair<AutomationElement, int>>();
            queue.Enqueue(new KeyValuePair<AutomationElement, int>(root, 0));
            int visited = 0;
            const int MaxNodes = 600, MaxDepth = 14;
            while (queue.Count > 0 && visited < MaxNodes)
            {
                var kv = queue.Dequeue();
                var el = kv.Key;
                visited++;
                ControlType ct = null; string cls = "", aid = "";
                try { ct = el.Current.ControlType; cls = el.Current.ClassName ?? ""; aid = el.Current.AutomationId ?? ""; }
                catch { continue; }
                if (ct == ControlType.Document && !firefoxPass) continue;  // web content — never
                if (ct == ControlType.Edit)
                {
                    var a = aid.ToLowerInvariant();
                    if (firefoxPass)
                    {
                        if (a == "urlbar-input") return el;
                    }
                    else if (cls == "OmniboxViewViews" || a == "urlbar-input" || a == "omnibox"
                        || a == "address and search bar" || a.Contains("address"))
                        return el;
                }
                if (kv.Value >= MaxDepth) continue;
                AutomationElement child = null;
                try { child = walker.GetFirstChild(el); } catch { }
                while (child != null)
                {
                    queue.Enqueue(new KeyValuePair<AutomationElement, int>(child, kv.Value + 1));
                    try { child = walker.GetNextSibling(child); } catch { child = null; }
                }
            }
            return null;
        }

        // tabs <hwnd> — list browser tab titles, one per line. Matches the
        // focusTracker tab-preload reader.
        private static int Tabs(string[] args, System.IO.TextWriter o)
        {
            if (args.Length < 2) return 0;
            long h;
            if (!long.TryParse(args[1], out h)) return 0;
            var root = AutomationElement.FromHandle(new IntPtr(h));
            if (root == null) return 0;
            try { var _ = root.Current.Name; } catch { } // wake Chrome's a11y provider
            System.Threading.Thread.Sleep(500);

            var tabCond = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Tab);
            var allTabs = root.FindAll(TreeScope.Descendants, tabCond);
            AutomationElement strip = null;
            foreach (AutomationElement t in allTabs)
            {
                try { if (t.Current.ClassName == "HorizontalTabStripRegionView") { strip = t; break; } } catch { }
            }
            if (strip == null && allTabs.Count > 0) strip = allTabs[0];
            if (strip == null) return 0;

            var itemCond = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.TabItem);
            var tabs = strip.FindAll(TreeScope.Descendants, itemCond);
            foreach (AutomationElement ti in tabs)
            {
                string name;
                try { name = ti.Current.Name ?? ""; } catch { name = ""; }
                o.Write(name);
                o.Write("\n");
            }
            return 0;
        }

        // omnibox <hwnd> — Chrome/Edge omnibox value (host or URL), even without a
        // scheme. Matches focusTracker._fetchAndApplyFaviconWin. Prints "URL\t<val>".
        private static int Omnibox(string[] args, System.IO.TextWriter o)
        {
            if (args.Length < 2) return 0;
            long h;
            if (!long.TryParse(args[1], out h)) return 0;
            var root = AutomationElement.FromHandle(new IntPtr(h));
            if (root == null) return 0;
            // The same scoped finder as `url` (never enters web content).
            var omni = FindAddressBar(root, false) ?? FindAddressBar(root, true);
            if (omni == null) return 0;
            object vp;
            if (omni.TryGetCurrentPattern(ValuePattern.Pattern, out vp))
            {
                var val = ((ValuePattern)vp).Current.Value ?? "";
                if (val.Length > 3 && !Regex.IsMatch(val, "\\s")) o.Write("URL\t" + val);
            }
            return 0;
        }

        private static string Norm(string s)
        {
            if (s == null) return "";
            return s.Replace('–', '-').Replace('—', '-').Replace('‒', '-').Trim();
        }

        // extract-windows <limit> <spec>...  — read document text from one or more
        // browser-tab/window specs, switching tabs as needed. Mirrors
        // screenCapture.runExtractBatch's PowerShell, including its marker protocol:
        //   <<<QM_WINDOW_START>>> / title / <<<QM_WINDOW_BODY>>> / text / <<<QM_WINDOW_END>>>
        //   or <<<QM_WINDOW_SKIP>>> per spec.
        // Spec forms: "hwnd|tabTitle" | "hwnd:tabIndex" | "hwnd".
        private static int ExtractWindows(string[] args, System.IO.TextWriter o)
        {
            if (args.Length < 2) return 0;
            int limit;
            if (!int.TryParse(args[1], out limit)) limit = 24000;

            for (int si = 2; si < args.Length; si++)
            {
                try { ExtractOne(args[si], limit, o); }
                catch { o.WriteLine("<<<QM_WINDOW_SKIP>>>"); }
            }
            return 0;
        }

        private static void ExtractOne(string spec, int limit, System.IO.TextWriter o)
        {
            string tabTitleStr = "";
            int legacyTabIdx = -1;
            long hwndVal;

            int pipe = spec.IndexOf('|');
            int colon = spec.IndexOf(':');
            if (pipe >= 0)
            {
                long.TryParse(spec.Substring(0, pipe), out hwndVal);
                tabTitleStr = spec.Substring(pipe + 1);
            }
            else if (colon >= 0)
            {
                var pts = spec.Split(':');
                long.TryParse(pts[0], out hwndVal);
                int.TryParse(pts[1], out legacyTabIdx);
            }
            else
            {
                long.TryParse(spec, out hwndVal);
            }

            var hwnd = new IntPtr(hwndVal);

            // NON-INTRUSIVE: for a browser-tab spec, only read it if it's ALREADY the
            // active tab. We never switch tabs — on Chrome, activating a background tab
            // (by ANY method: InvokePattern.Invoke OR SelectionItemPattern.Select)
            // visibly raises/switches the browser, which "hijacks" the user. An inactive
            // selected tab is skipped here and the caller falls back to its title only.
            if (tabTitleStr != "" || legacyTabIdx >= 0)
            {
                var rootTmp = AutomationElement.FromHandle(hwnd);
                if (rootTmp == null) { o.WriteLine("<<<QM_WINDOW_SKIP>>>"); return; }
                var tc = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.TabItem);
                var tabs = rootTmp.FindAll(TreeScope.Descendants, tc);

                int targetIdx = -1;
                if (tabTitleStr != "")
                {
                    var normTitle = Norm(tabTitleStr);
                    for (int i = 0; i < tabs.Count; i++)
                    {
                        string tn;
                        try { tn = Norm(tabs[i].Current.Name); } catch { tn = ""; }
                        if (tn != "" && (tn == normTitle || tn.Contains(normTitle) || normTitle.Contains(tn))) { targetIdx = i; break; }
                    }
                }
                else { targetIdx = legacyTabIdx; }

                bool targetIsActive = false;
                if (targetIdx >= 0 && targetIdx < tabs.Count)
                {
                    try { targetIsActive = (bool)tabs[targetIdx].GetCurrentPropertyValue(SelectionItemPattern.IsSelectedProperty); }
                    catch { targetIsActive = false; }
                }
                if (!targetIsActive) { o.WriteLine("<<<QM_WINDOW_SKIP>>>"); return; }
            }

            var root = AutomationElement.FromHandle(hwnd);
            if (root == null) { o.WriteLine("<<<QM_WINDOW_SKIP>>>"); return; }
            string winTitle;
            try { winTitle = root.Current.Name; } catch { winTitle = ""; }
            var docCond = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Document);
            var doc = root.FindFirst(TreeScope.Descendants, docCond);
            if (doc != null)
            {
                try
                {
                    object tpo;
                    if (doc.TryGetCurrentPattern(TextPattern.Pattern, out tpo))
                    {
                        var tp = (TextPattern)tpo;
                        var raw = tp.DocumentRange.GetText(limit);
                        // DocumentRange starts at the TOP of the DOM. When the page is
                        // longer than the budget (chat threads, long docs), head-only
                        // text misses everything the user is actually looking at — so
                        // prefer the VIEWPORT text (GetVisibleRanges) for overflowing
                        // documents. Short pages keep the full-document read.
                        if (raw != null && raw.Length >= limit)
                        {
                            try
                            {
                                var vis = tp.GetVisibleRanges();
                                if (vis != null && vis.Length > 0)
                                {
                                    var vb = new StringBuilder();
                                    foreach (var vr in vis)
                                    {
                                        string vt; try { vt = vr.GetText(limit) ?? ""; } catch { vt = ""; }
                                        if (vt.Trim().Length > 0) vb.AppendLine(vt);
                                        if (vb.Length >= limit) break;
                                    }
                                    var visText = vb.ToString().Trim();
                                    if (visText.Length > 150)
                                        raw = "[Page is longer than fits — this is the portion currently VISIBLE on the user's screen]\n" + visText;
                                }
                            }
                            catch { /* keep head-of-document text */ }
                        }
                        var text = Regex.Replace((raw ?? "").Trim(), "\\n{3,}", "\n\n");
                        if (text.Length > 150)
                        {
                            o.WriteLine("<<<QM_WINDOW_START>>>");
                            o.WriteLine(winTitle);
                            o.WriteLine("<<<QM_WINDOW_BODY>>>");
                            o.WriteLine(text);
                            o.WriteLine("<<<QM_WINDOW_END>>>");
                        }
                        else { o.WriteLine("<<<QM_WINDOW_SKIP>>>"); }
                    }
                    else { o.WriteLine("<<<QM_WINDOW_SKIP>>>"); }
                }
                catch { o.WriteLine("<<<QM_WINDOW_SKIP>>>"); }
            }
            else { o.WriteLine("<<<QM_WINDOW_SKIP>>>"); }
        }

        private static bool TryInvokeOrSelect(AutomationElement el)
        {
            object ip;
            if (el.TryGetCurrentPattern(InvokePattern.Pattern, out ip)) { try { ((InvokePattern)ip).Invoke(); return true; } catch { } }
            object sp;
            if (el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out sp)) { try { ((SelectionItemPattern)sp).Select(); return true; } catch { } }
            return false;
        }

        // uwp-icon <processName> — resolve a UWP/packaged app's icon as base64 PNG.
        // Mirrors uwpIcon.js: Appx manifest PNG first (derived from the exe path,
        // no Get-AppxPackage cmdlet needed), then UIA + WM_GETICON fallback.
        // Prints "<fullExePath>\t<base64>" on success.
        private static int UwpIcon(string[] args, System.IO.TextWriter o)
        {
            if (args.Length < 2) return 0;
            var name = args[1];
            Process proc = null;
            try
            {
                var procs = Process.GetProcessesByName(name);
                if (procs.Length > 0) proc = procs[0];
            }
            catch { }
            if (proc == null) return 0;

            string fullPath = "";
            IntPtr ph = OpenProcess(0x1000, false, proc.Id); // PROCESS_QUERY_LIMITED_INFORMATION
            if (ph != IntPtr.Zero)
            {
                var sb = new StringBuilder(1024);
                int sz = sb.Capacity;
                if (QueryFullProcessImageName(ph, 0, sb, ref sz)) fullPath = sb.ToString();
                CloseHandle(ph);
            }

            string b64 = "";
            string src = "none";

            // Primary: the AUTHORITATIVE shell icon. IShellItemImageFactory, given
            // the app's AppUserModelID, returns the exact bitmap Windows renders in
            // Start / the app list — correct by construction (blue Outlook, green
            // Spotify). This avoids guessing which Appx manifest asset is the brand
            // icon (new Outlook ships an orange targetsize asset) and avoids the
            // unreliable WM_GETICON window icon (also orange for new Outlook).
            try { b64 = IconFromShell(name); if (!string.IsNullOrEmpty(b64)) src = "shell"; } catch (Exception ex) { Console.Error.WriteLine("shell err: " + ex.Message); }

            // Fallback 1: Appx manifest. The package InstallLocation is the directory
            // chain containing the exe under ...\WindowsApps\<pkg>\ — find AppxManifest.xml
            // by walking up from the exe directory (no Get-AppxPackage needed).
            bool isWindowsApps = fullPath.IndexOf("\\WindowsApps\\", StringComparison.OrdinalIgnoreCase) >= 0;
            if (string.IsNullOrEmpty(b64) && isWindowsApps)
            {
                try { b64 = IconFromAppxManifest(fullPath); if (!string.IsNullOrEmpty(b64)) src = "manifest"; } catch (Exception ex) { Console.Error.WriteLine("manifest err: " + ex.Message); }
            }

            // NOTE: no WM_GETICON fallback here. uwp-icon now returns ONLY an
            // authoritative packaged-app icon (shell or manifest) or "" — so JS
            // callers can treat a result as trustworthy for ANY app (used to fix
            // new Outlook, whose host exe isn't under \WindowsApps\ but which the
            // shell resolves via its AppUserModelID), and fall back to getFileIcon /
            // WM_GETICON themselves for non-packaged apps. (IconFromWindow remains
            // available for other callers.)
            Console.Error.WriteLine("uwp-icon name=" + name + " exe=" + fullPath + " winApps=" + isWindowsApps + " src=" + src);
            if (!string.IsNullOrEmpty(b64)) o.Write(fullPath + "\t" + b64);
            return 0;
        }

        private static string IconFromAppxManifest(string fullPath)
        {
            string dir = Path.GetDirectoryName(fullPath);
            string installLoc = null;
            for (int up = 0; up < 4 && dir != null; up++)
            {
                if (File.Exists(Path.Combine(dir, "AppxManifest.xml"))) { installLoc = dir; break; }
                dir = Path.GetDirectoryName(dir);
            }
            if (installLoc == null) return "";

            var doc = new XmlDocument();
            doc.Load(Path.Combine(installLoc, "AppxManifest.xml"));

            var candidates = new List<string>();

            // 1) STORE LOGO (the package brand icon — <Properties><Logo>). This is
            //    the icon the Store and Start menu display, and it is the brand
            //    colour mark (e.g. blue Outlook, green Spotify). Prefer it over the
            //    Square44x44Logo tile assets, whose *targetsize* variant can be a
            //    wrong-coloured / monochrome glyph (e.g. new Outlook ships an orange
            //    targetsize asset while its brand icon is blue; Spotify ships a white
            //    scale glyph while its brand icon is green).
            var logoEl = FindFirstByLocalName(doc.DocumentElement, "Logo");
            if (logoEl != null)
            {
                string storeRel = (logoEl.InnerText ?? "").Trim();
                if (!string.IsNullOrEmpty(storeRel))
                    AddAssetCandidates(candidates, Path.Combine(installLoc, storeRel));
            }

            // 2) Square44x44Logo / Square150x150Logo tile assets (fallback). For
            //    apps with no usable StoreLogo we fall back to the standalone
            //    full-colour taskbar icon: targetsize *_altform-unplated first, then
            //    plated targetsize, then the scale-* tile glyph (may be monochrome).
            var ve = FindFirstByLocalName(doc.DocumentElement, "VisualElements");
            if (ve != null)
            {
                string iconRel = ve.GetAttribute("Square44x44Logo");
                if (string.IsNullOrEmpty(iconRel)) iconRel = ve.GetAttribute("Square150x150Logo");
                if (!string.IsNullOrEmpty(iconRel))
                    AddAssetCandidates(candidates, Path.Combine(installLoc, iconRel));
            }

            foreach (var c in candidates)
            {
                try { if (File.Exists(c)) { Console.Error.WriteLine("manifest icon file: " + c); return Convert.ToBase64String(File.ReadAllBytes(c)); } } catch { }
            }
            return "";
        }

        // Authoritative app icon: resolve the process's AppUserModelID, then ask the
        // shell (IShellItemImageFactory on shell:AppsFolder\<AUMID>) for the same
        // bitmap Start/the app list renders. Returns base64 PNG, or "" if the process
        // isn't a packaged app or the shell has no image for it.
        private static string IconFromShell(string name)
        {
            string aumid = null;
            Process[] procs;
            try { procs = Process.GetProcessesByName(name); } catch { return ""; }
            foreach (var p in procs)
            {
                IntPtr ph = OpenProcess(0x1000, false, p.Id); // PROCESS_QUERY_LIMITED_INFORMATION
                if (ph == IntPtr.Zero) continue;
                try
                {
                    uint len = 520;
                    var sb = new StringBuilder((int)len);
                    int rc = GetApplicationUserModelId(ph, ref len, sb); // 0 = ERROR_SUCCESS
                    if (rc == 0 && sb.Length > 0) { aumid = sb.ToString(); break; }
                }
                finally { CloseHandle(ph); }
            }
            if (string.IsNullOrEmpty(aumid)) { Console.Error.WriteLine("shell: no AUMID for " + name); return ""; }
            Console.Error.WriteLine("shell: AUMID=" + aumid);

            try { CoInitializeEx(IntPtr.Zero, 0x2 /* COINIT_APARTMENTTHREADED */); } catch { }

            IShellItemImageFactory factory = null;
            try
            {
                var iid = IID_IShellItemImageFactory;
                SHCreateItemFromParsingName("shell:AppsFolder\\" + aumid, IntPtr.Zero, ref iid, out factory);
            }
            catch (Exception ex) { Console.Error.WriteLine("shell: SHCreateItem failed: " + ex.Message); return ""; }
            if (factory == null) return "";

            IntPtr hbmp = IntPtr.Zero;
            try
            {
                // SIIGBF_ICONONLY (0x4) | SIIGBF_BIGGERSIZEOK (0x1)
                int hr = factory.GetImage(new SIZE(256, 256), 0x4 | 0x1, out hbmp);
                if (hr != 0 || hbmp == IntPtr.Zero) { Console.Error.WriteLine("shell: GetImage hr=" + hr); return ""; }
                return HBitmapToPngBase64(hbmp);
            }
            finally
            {
                if (hbmp != IntPtr.Zero) DeleteObject(hbmp);
                try { Marshal.ReleaseComObject(factory); } catch { }
            }
        }

        // Convert a 32bpp top-down ARGB HBITMAP (as returned by IShellItemImageFactory,
        // premultiplied alpha) into a base64 PNG with straight alpha preserved.
        private static string HBitmapToPngBase64(IntPtr hbmp)
        {
            var bm = new BITMAP();
            if (GetObject(hbmp, Marshal.SizeOf(typeof(BITMAP)), ref bm) == 0) return "";
            int w = bm.bmWidth, h = bm.bmHeight;
            if (w <= 0 || h <= 0 || w > 1024 || h > 1024) return "";

            var bi = new BITMAPINFOHEADER
            {
                biSize = (uint)Marshal.SizeOf(typeof(BITMAPINFOHEADER)),
                biWidth = w,
                biHeight = -h,   // negative → top-down
                biPlanes = 1,
                biBitCount = 32,
                biCompression = 0, // BI_RGB
            };
            byte[] bits = new byte[w * h * 4]; // BGRA
            IntPtr hdc = CreateCompatibleDC(IntPtr.Zero);
            if (hdc == IntPtr.Zero) return "";
            try { if (GetDIBits(hdc, hbmp, 0, (uint)h, bits, ref bi, 0) == 0) return ""; }
            finally { DeleteDC(hdc); }

            // Un-premultiply (premultiplied → straight) so PNG edges aren't darkened.
            bool anyAlpha = false;
            for (int i = 3; i < bits.Length; i += 4) { if (bits[i] != 0) { anyAlpha = true; break; } }
            for (int i = 0; i + 3 < bits.Length; i += 4)
            {
                byte a = bits[i + 3];
                if (!anyAlpha) { bits[i + 3] = 255; continue; }
                if (a != 0 && a != 255)
                {
                    bits[i]     = (byte)Math.Min(255, bits[i]     * 255 / a);
                    bits[i + 1] = (byte)Math.Min(255, bits[i + 1] * 255 / a);
                    bits[i + 2] = (byte)Math.Min(255, bits[i + 2] * 255 / a);
                }
            }

            using (var bmp = new Bitmap(w, h, PixelFormat.Format32bppArgb))
            {
                var rect = new Rectangle(0, 0, w, h);
                var d = bmp.LockBits(rect, ImageLockMode.WriteOnly, PixelFormat.Format32bppArgb);
                Marshal.Copy(bits, 0, d.Scan0, bits.Length);
                bmp.UnlockBits(d);
                using (var ms = new MemoryStream()) { bmp.Save(ms, ImageFormat.Png); return Convert.ToBase64String(ms.ToArray()); }
            }
        }

        // Expand a manifest asset reference (e.g. "Assets\Square44x44Logo.png") into
        // the concrete on-disk variants Windows actually ships, best-colour first.
        private static void AddAssetCandidates(List<string> candidates, string baseP)
        {
            string ext = Path.GetExtension(baseP);
            string stem = baseP.Substring(0, baseP.Length - ext.Length);
            var sizes = new[] { ".targetsize-256", ".targetsize-96", ".targetsize-48", ".targetsize-44", ".targetsize-32", ".targetsize-24" };
            // targetsize unplated (transparent full-colour) → plated targetsize
            foreach (var t in sizes) candidates.Add(stem + t + "_altform-unplated" + ext);
            foreach (var t in sizes) candidates.Add(stem + t + ext);
            // scale-* variants (for a tile-glyph asset these can be monochrome, so
            // they sit after targetsize; for a StoreLogo they are the real brand icon)
            foreach (var s in new[] { ".scale-400", ".scale-200", ".scale-150", ".scale-125", ".scale-100" }) candidates.Add(stem + s + ext);
            candidates.Add(baseP);
        }

        private static XmlElement FindFirstByLocalName(XmlElement el, string localName)
        {
            if (el == null) return null;
            if (el.LocalName == localName) return el;
            foreach (var child in el.ChildNodes)
            {
                var ce = child as XmlElement;
                if (ce == null) continue;
                var found = FindFirstByLocalName(ce, localName);
                if (found != null) return found;
            }
            return null;
        }

        private static string IconFromWindow(int processId)
        {
            var desktop = AutomationElement.RootElement;
            var cond = new PropertyCondition(AutomationElement.ProcessIdProperty, processId);
            var win = desktop.FindFirst(TreeScope.Children, cond);
            if (win == null) return "";
            var hw = new IntPtr(win.Current.NativeWindowHandle);
            IntPtr h = SendMessage(hw, 0x7F, new IntPtr(2), IntPtr.Zero);   // WM_GETICON, ICON_SMALL2
            if (h == IntPtr.Zero) h = SendMessage(hw, 0x7F, IntPtr.Zero, IntPtr.Zero); // ICON_SMALL
            if (h == IntPtr.Zero) h = GetClassLongPtr(hw, -34); // GCLP_HICON
            if (h == IntPtr.Zero) h = GetClassLongPtr(hw, -14); // GCL_HICON
            if (h == IntPtr.Zero) return "";
            using (var ic = Icon.FromHandle(h))
            using (var bm = ic.ToBitmap())
            using (var ms = new MemoryStream())
            {
                bm.Save(ms, ImageFormat.Png);
                return Convert.ToBase64String(ms.ToArray());
            }
        }

        // capture-window <hwnd> <outPng>            — full window via PrintWindow.
        // capture-window-bottom <hwnd> <frac> <outPng> — bottom fraction only.
        // Mirrors screenCapture._printWindowFull / captureWindowBottomBase64. Uses
        // PrintWindow(PW_RENDERFULLCONTENT) so it works on occluded/HW-accelerated
        // windows. Writes a PNG to outPng (read back by the caller).
        private static int CaptureWindow(string[] args, bool bottom)
        {
            if (args.Length < (bottom ? 4 : 3)) return 2;
            long hwndVal;
            if (!long.TryParse(args[1], out hwndVal)) return 2;
            double frac = 0.15;
            string outPng;
            if (bottom)
            {
                double.TryParse(args[2], NumberStyles.Float, CultureInfo.InvariantCulture, out frac);
                outPng = args[3];
            }
            else { outPng = args[2]; }

            IntPtr h = new IntPtr(hwndVal);
            // A minimised window "renders" as its parked caption bar (~160x28):
            // not a picture of anything. Refuse it so the caller falls back.
            if (IsIconic(h)) return 1;
            // Measure the window in ITS OWN DPI mode, so GetWindowRect and
            // PrintWindow's output agree: physical pixels for a DPI-aware window
            // (Chrome, modern apps), logical for an old DPI-unaware one (which
            // PrintWindow renders at its logical size — measuring it in physical
            // pixels left a blank right/bottom strip).
            MatchWindowDpiContext(h);
            RECT r;
            if (!GetWindowRect(h, out r)) return 1;
            int w = r.R - r.L, wh = r.B - r.T;
            if (w <= 0 || wh <= 0) return 1;

            using (var full = new Bitmap(w, wh))
            {
                using (var g = Graphics.FromImage(full))
                {
                    IntPtr dc = g.GetHdc();
                    PrintWindow(h, dc, 2); // PW_RENDERFULLCONTENT
                    g.ReleaseHdc(dc);
                }
                if (bottom)
                {
                    int ch = (int)(wh * frac), cy = wh - ch;
                    if (ch <= 0) return 1;
                    using (var crop = full.Clone(new Rectangle(0, cy, w, ch), full.PixelFormat))
                        crop.Save(outPng, ImageFormat.Png);
                }
                else { full.Save(outPng, ImageFormat.Png); }
            }
            return 0;
        }

        // capture-screen <x> <y> <w> <h> <outPng> — copy a monitor region via GDI
        // (CopyFromScreen). Unlike desktopCapturer it does NOT init Windows.Graphics.
        // Capture, so it can't stall the desktop compositor (that froze the whole
        // machine on command-mode trigger). Mirrors the PowerShell CopyFromScreen.
        private static int CaptureScreen(string[] args)
        {
            if (args.Length < 6) return 2;
            int x, y, w, h;
            if (!int.TryParse(args[1], out x) || !int.TryParse(args[2], out y)
                || !int.TryParse(args[3], out w) || !int.TryParse(args[4], out h)) return 2;
            if (w <= 0 || h <= 0) return 1;
            string outPng = args[5];
            // The caller passes PHYSICAL pixels (screen.dipToScreenRect in
            // winCapture.js); CopyFromScreen reads them as such only when this
            // process is DPI aware — otherwise Windows virtualises the coordinates
            // and a scaled display came back cropped or offset.
            EnsurePerMonitorDpiAware();
            using (var bmp = new Bitmap(w, h))
            {
                using (var g = Graphics.FromImage(bmp))
                    g.CopyFromScreen(x, y, 0, 0, bmp.Size);
                bmp.Save(outPng, ImageFormat.Png);
            }
            return 0;
        }

        // stitch-images <outJpg> <inPng>...  — stack images vertically into a JPEG.
        // Mirrors the System.Drawing stitch in screenCapture.captureByHwnds.
        private static int StitchImages(string[] args)
        {
            if (args.Length < 3) return 2;
            string outJpg = args[1];
            var imgs = new List<Image>();
            try
            {
                for (int i = 2; i < args.Length; i++) imgs.Add(Image.FromFile(args[i]));
                int tw = 0, th = 0;
                foreach (var im in imgs) { if (im.Width > tw) tw = im.Width; th += im.Height; }
                if (tw <= 0 || th <= 0) return 1;
                using (var fin = new Bitmap(tw, th))
                {
                    using (var g = Graphics.FromImage(fin))
                    {
                        int y = 0;
                        foreach (var im in imgs) { g.DrawImage(im, 0, y); y += im.Height; }
                    }
                    fin.Save(outJpg, ImageFormat.Jpeg);
                }
            }
            finally { foreach (var im in imgs) { try { im.Dispose(); } catch { } } }
            return 0;
        }

        // activate-tab <hwnd> <tabTitle>  — select a browser tab by (normalized) title.
        // Mirrors screenCapture.activateTab.
        private static int ActivateTab(string[] args)
        {
            if (args.Length < 3) return 2;
            long hwndVal;
            if (!long.TryParse(args[1], out hwndVal)) return 2;
            var root = AutomationElement.FromHandle(new IntPtr(hwndVal));
            if (root == null) return 0;
            var normTarget = Norm(args[2]);
            var cond = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.TabItem);
            var tabs = root.FindAll(TreeScope.Descendants, cond);
            foreach (AutomationElement t in tabs)
            {
                string tn;
                try { tn = Norm(t.Current.Name); } catch { continue; }
                if (tn != "" && (tn == normTarget || tn.Contains(normTarget) || normTarget.Contains(tn)))
                {
                    TryInvokeOrSelect(t);
                    Thread.Sleep(600);
                    break;
                }
            }
            return 0;
        }

        // ── Media control (WinRT GSMTC) ──────────────────────────────────────────
        // media-pause  → pauses media only if something is Playing; prints "paused"
        //                if it paused, else "none" (caller resumes only what it paused).
        // media-resume → resumes the current session.
        // Done via reflection over the WinRT projection (same approach the old inline
        // PowerShell used) so the build needs no Windows metadata (.winmd) reference —
        // only System.Runtime.WindowsRuntime for the AsTask() extension.
        private static readonly Type GsmtcType =
            Type.GetType("Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType=WindowsRuntime");
        private static MethodInfo _asTaskOf1;

        private static MethodInfo AsTaskGeneric()
        {
            if (_asTaskOf1 != null) return _asTaskOf1;
            // Type.GetType won't bind a GAC assembly from its SHORT name — Fusion
            // needs the full identity (version/culture/PKT). Try the fully-qualified
            // name first (System.Runtime.WindowsRuntime's identity is stable across
            // 4.5–4.8), then the short name, then scan the load context.
            Type wrse =
                Type.GetType("System.WindowsRuntimeSystemExtensions, System.Runtime.WindowsRuntime, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b77a5c561934e089")
                ?? Type.GetType("System.WindowsRuntimeSystemExtensions, System.Runtime.WindowsRuntime");
            if (wrse == null)
            {
                try
                {
                    var asm = Assembly.Load("System.Runtime.WindowsRuntime, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b77a5c561934e089");
                    wrse = asm.GetType("System.WindowsRuntimeSystemExtensions");
                }
                catch { }
            }
            if (wrse == null)
            {
                foreach (var asm in AppDomain.CurrentDomain.GetAssemblies())
                {
                    if (asm.GetName().Name == "System.Runtime.WindowsRuntime")
                    { wrse = asm.GetType("System.WindowsRuntimeSystemExtensions"); if (wrse != null) break; }
                }
            }
            if (wrse == null) return null;
            foreach (var m in wrse.GetMethods())
            {
                if (m.Name == "AsTask" && m.IsGenericMethodDefinition &&
                    m.GetParameters().Length == 1 &&
                    m.GetParameters()[0].ParameterType.Name == "IAsyncOperation`1")
                { _asTaskOf1 = m; break; }
            }
            return _asTaskOf1;
        }

        private static object MediaSession()
        {
            if (GsmtcType == null || AsTaskGeneric() == null) return null;
            var requestAsync = GsmtcType.GetMethod("RequestAsync", BindingFlags.Public | BindingFlags.Static, null, Type.EmptyTypes, null);
            var op = requestAsync.Invoke(null, null);
            var task = (Task)AsTaskGeneric().MakeGenericMethod(GsmtcType).Invoke(null, new[] { op });
            if (!task.Wait(2000)) return null;
            var mgr = task.GetType().GetProperty("Result").GetValue(task);
            if (mgr == null) return null;
            return mgr.GetType().GetMethod("GetCurrentSession").Invoke(mgr, null);
        }

        private static void AwaitBoolOp(object op)
        {
            if (op == null) return;
            var task = (Task)AsTaskGeneric().MakeGenericMethod(typeof(bool)).Invoke(null, new[] { op });
            task.Wait(1000);
        }

        private static int MediaPause(System.IO.TextWriter o)
        {
            // Always exit 0 and write a precise reason token so the caller can log
            // exactly WHY media control failed (which reflection step returned null,
            // or the real exception) instead of a silent no-op.
            try
            {
                if (GsmtcType == null) { o.Write("nowinrt:no-gsmtc-type"); return 0; }
                if (AsTaskGeneric() == null) { o.Write("nowinrt:no-astask"); return 0; }
                var session = MediaSession();
                if (session == null) { o.Write("none"); return 0; }
                var info = session.GetType().GetMethod("GetPlaybackInfo").Invoke(session, null);
                var status = info.GetType().GetProperty("PlaybackStatus").GetValue(info);
                if (status != null && status.ToString() == "Playing")
                {
                    AwaitBoolOp(session.GetType().GetMethod("TryPauseAsync").Invoke(session, null));
                    o.Write("paused");
                    return 0;
                }
                o.Write("none");
            }
            catch (Exception ex) { o.Write("err:" + ex.GetType().Name + ":" + ((ex.InnerException ?? ex).Message ?? "").Replace("\r", " ").Replace("\n", " ")); }
            return 0;
        }

        private static int MediaResume(System.IO.TextWriter o)
        {
            try
            {
                if (GsmtcType == null) { o.Write("nowinrt:no-gsmtc-type"); return 0; }
                if (AsTaskGeneric() == null) { o.Write("nowinrt:no-astask"); return 0; }
                var session = MediaSession();
                if (session == null) { o.Write("nosession"); return 0; }
                AwaitBoolOp(session.GetType().GetMethod("TryPlayAsync").Invoke(session, null));
                o.Write("resumed");
            }
            catch (Exception ex) { o.Write("err:" + ex.GetType().Name + ":" + ((ex.InnerException ?? ex).Message ?? "").Replace("\r", " ").Replace("\n", " ")); }
            return 0;
        }

        // ── Speaker observation (meeting-app UI polling) ─────────────────────────
        //
        // ax-dump / speakers / speakers-watch read a meeting app's window so the
        // desktop app can tell WHO is on a call and who is speaking, and attach real
        // names to diarized "Speaker N" labels. Two trees are read:
        //
        //   · UIA, via TreeWalker.RawViewWalker — names, control types, class names,
        //     automation ids. RAW view rather than the control view on purpose:
        //     Chromium-hosted UI (Zoom's modern client, new Teams' WebView2, Slack's
        //     Electron and a browser showing Meet all render the call in embedded
        //     Chromium) marks plain <div>s as non-control elements, and an
        //     active-speaker marker lives on exactly such a div, which the control
        //     view would drop. Navigation goes through a CacheRequest so each node
        //     costs ONE cross-process call instead of one per property.
        //   · MSAA + IAccessible2 — the same names via accName PLUS the element's
        //     HTML `class` attribute: Chromium exposes it through IAccessible2's
        //     object attributes ("class:kssMZb;id:...;tag:div;"), which is how a
        //     hashed active-speaker class becomes observable at all. The IA2 read is
        //     per node, inside its own try/catch, and simply absent when the object
        //     is not IA2 (native Win32/Qt controls) — see Ia2Attributes.
        //
        // Nothing app-specific is hardcoded: regexes, class names, control kinds and
        // walk bounds arrive as arguments (the desktop app loads them from
        // speaker-markers.json per app, and picks the window per app from its
        // targets table), so one helper serves Zoom, Teams, Slack and Meet alike
        // and stays generic across their builds. Chromium's tree is built lazily —
        // see WakeA11y — so each command touches the root before it walks.
        //
        //   ax-dump <target> [maxNodes=1500] [maxDepth=12]
        //       Two JSON lines: {"kind":"uia",...,"nodes":[...]} then
        //       {"kind":"ia2","base":<uiaCount>,...,"nodes":[...]}. Node fields:
        //       name, className, automationId, controlType (UIA) / MSAA role text
        //       (ia2), depth, parent (index into the concatenated list), rect
        //       [l,t,w,h], and for ia2 nodes ia2Class / ia2Attrs when obtainable.
        //       Two lines so a reader keeps the UIA half even if the IA2 half fails.
        //   speakers <target> [speakingRegex] [mutedRegex] [class1,class2]
        //            [participantRegex] [maxNodes] [maxDepth] [budgetMs] [participantKinds]
        //       One compact JSON sample — see SpeakerSample. "" or "-" = unset.
        //       With classes configured the IA2 tree is walked (it carries the
        //       classes and the same names); otherwise the UIA tree.
        //   speakers-watch <target> [intervalMs=800] [...the same args as speakers]
        //       One sample per line every intervalMs until stdin closes (or stdout
        //       breaks — the parent is gone). One process per meeting, not one exec
        //       per second.
        //   <target> = decimal hwnd | pid:<pid> (that process's main window) |
        //              case-insensitive title regex over top-level windows (the
        //              largest match wins, so a meeting window beats a pop-out).

        private sealed class AxNode
        {
            public string Src = "uia";
            public string Name = "";
            public string ClassName = "";
            public string AutomationId = "";
            public string ControlType = "";   // UIA control type ("ListItem") or MSAA role text ("list item")
            public string Ia2Class;           // HTML class via IAccessible2; null = not obtainable
            public string Ia2Attrs;           // raw IA2 attribute string (dump only); null otherwise
            public int Depth;
            public int Parent = -1;
            public bool HasRect;
            public int L, T, W, H;
        }

        private sealed class Ia2Item
        {
            public Accessibility.IAccessible Acc;
            public object ChildId;   // boxed 0 = CHILDID_SELF (a full object); other ints = simple child of Acc
            public int Parent;
        }

        private sealed class SpeakerOpts
        {
            public Regex Speaking, Muted, Participant;
            public string[] Classes = new string[0];
            public string[] Kinds = new string[] { "ListItem" };
            public int MaxNodes = 2000, MaxDepth = 14, BudgetMs = 600;
        }

        private static int ClampInt(int v, int lo, int hi) { return v < lo ? lo : (v > hi ? hi : v); }

        private static int ArgInt(string[] args, int i, int dflt)
        {
            int v;
            if (args.Length > i && int.TryParse(args[i], NumberStyles.Integer, CultureInfo.InvariantCulture, out v)) return v;
            return dflt;
        }

        // "" and "-" both mean "unset": positional arguments can't be skipped, and
        // an empty argv entry survives Node's quoting less reliably than a dash.
        private static string ArgStr(string[] args, int i)
        {
            if (args.Length <= i) return null;
            var s = args[i];
            if (s == null || s.Length == 0 || s == "-") return null;
            return s;
        }

        private static Regex ArgRegex(string[] args, int i)
        {
            var s = ArgStr(args, i);
            if (s == null) return null;
            try { return new Regex(s, RegexOptions.IgnoreCase | RegexOptions.CultureInvariant, TimeSpan.FromMilliseconds(100)); }
            catch { return null; }   // a bad marker disables one rule, never the command
        }

        private static string[] ArgList(string[] args, int i, string[] dflt)
        {
            var s = ArgStr(args, i);
            if (s == null) return dflt;
            var list = new List<string>();
            foreach (var part in s.Split(new char[] { ',' }, StringSplitOptions.RemoveEmptyEntries))
            {
                var p = part.Trim();
                if (p.Length > 0) list.Add(p);
            }
            return list.ToArray();
        }

        private static SpeakerOpts ParseSpeakerOpts(string[] args, int start)
        {
            var op = new SpeakerOpts();
            op.Speaking = ArgRegex(args, start);
            op.Muted = ArgRegex(args, start + 1);
            op.Classes = ArgList(args, start + 2, new string[0]);
            op.Participant = ArgRegex(args, start + 3);
            op.MaxNodes = ClampInt(ArgInt(args, start + 4, op.MaxNodes), 1, 20000);
            op.MaxDepth = ClampInt(ArgInt(args, start + 5, op.MaxDepth), 0, 64);
            op.BudgetMs = ClampInt(ArgInt(args, start + 6, op.BudgetMs), 50, 30000);
            op.Kinds = ArgList(args, start + 7, op.Kinds);
            return op;
        }

        // The window a target string names — see the command comment for the forms.
        private static IntPtr FindTargetWindow(string target)
        {
            if (string.IsNullOrEmpty(target)) return IntPtr.Zero;
            long h;
            if (long.TryParse(target, NumberStyles.Integer, CultureInfo.InvariantCulture, out h))
                return h > 0 ? new IntPtr(h) : IntPtr.Zero;
            if (target.StartsWith("pid:", StringComparison.OrdinalIgnoreCase))
            {
                int pid;
                if (!int.TryParse(target.Substring(4), NumberStyles.Integer, CultureInfo.InvariantCulture, out pid)) return IntPtr.Zero;
                try { return Process.GetProcessById(pid).MainWindowHandle; } catch { return IntPtr.Zero; }
            }
            Regex re;
            try { re = new Regex(target, RegexOptions.IgnoreCase | RegexOptions.CultureInvariant, TimeSpan.FromMilliseconds(100)); }
            catch { return IntPtr.Zero; }
            IntPtr best = IntPtr.Zero;
            double bestArea = -1;
            try
            {
                var tops = AutomationElement.RootElement.FindAll(TreeScope.Children, Condition.TrueCondition);
                for (int i = 0; i < tops.Count && i < 500; i++)
                {
                    string name = ""; int hwnd = 0; double area = 0;
                    try
                    {
                        name = tops[i].Current.Name ?? "";
                        hwnd = tops[i].Current.NativeWindowHandle;
                        var r = tops[i].Current.BoundingRectangle;
                        if (!r.IsEmpty) area = r.Width * r.Height;
                    }
                    catch { continue; }
                    if (hwnd == 0) continue;
                    bool hit;
                    try { hit = re.IsMatch(name); } catch { hit = false; }
                    if (hit && area > bestArea) { bestArea = area; best = new IntPtr(hwnd); }
                }
            }
            catch { }
            return best;
        }

        private static string ShortControlType(ControlType ct)
        {
            if (ct == null) return "";
            var pn = ct.ProgrammaticName ?? "";
            return pn.StartsWith("ControlType.") ? pn.Substring("ControlType.".Length) : pn;
        }

        private static void FillRect(AxNode n, AutomationElement el)
        {
            try
            {
                var r = el.Cached.BoundingRectangle;
                if (r.IsEmpty || double.IsNaN(r.Width) || double.IsInfinity(r.Width)) return;
                n.HasRect = true;
                n.L = (int)Math.Round(r.Left); n.T = (int)Math.Round(r.Top);
                n.W = (int)Math.Round(r.Width); n.H = (int)Math.Round(r.Height);
            }
            catch { }
        }

        // Breadth-first UIA walk from the window, raw view, bounded by node count,
        // depth and wall clock. Breadth-first so a cut-off keeps the shallow levels
        // whole; `Parent` indices let a reader rebuild the tree. Every property read
        // is cached by the navigation call that produced the element, so a node is
        // one cross-process round trip.
        private static List<AxNode> WalkUia(IntPtr hwnd, int maxNodes, int maxDepth, int budgetMs, bool wantRect, out bool partial)
        {
            partial = false;
            var nodes = new List<AxNode>();
            var sw = Stopwatch.StartNew();
            var cr = new CacheRequest();
            cr.Add(AutomationElement.NameProperty);
            cr.Add(AutomationElement.ClassNameProperty);
            cr.Add(AutomationElement.AutomationIdProperty);
            cr.Add(AutomationElement.ControlTypeProperty);
            cr.Add(AutomationElement.BoundingRectangleProperty);
            AutomationElement root = null;
            try { using (cr.Activate()) { root = AutomationElement.FromHandle(hwnd); } } catch { root = null; }
            if (root == null) return nodes;
            var walker = TreeWalker.RawViewWalker;
            var queue = new Queue<KeyValuePair<AutomationElement, int>>();
            queue.Enqueue(new KeyValuePair<AutomationElement, int>(root, -1));
            while (queue.Count > 0)
            {
                if (nodes.Count >= maxNodes || sw.ElapsedMilliseconds > budgetMs) { partial = true; break; }
                var cur = queue.Dequeue();
                var el = cur.Key;
                int parent = cur.Value;
                int depth = parent < 0 ? 0 : nodes[parent].Depth + 1;
                var n = new AxNode { Src = "uia", Depth = depth, Parent = parent };
                try { n.Name = el.Cached.Name ?? ""; } catch { }
                try { n.ClassName = el.Cached.ClassName ?? ""; } catch { }
                try { n.AutomationId = el.Cached.AutomationId ?? ""; } catch { }
                try { n.ControlType = ShortControlType(el.Cached.ControlType); } catch { }
                if (wantRect) FillRect(n, el);
                int idx = nodes.Count;
                nodes.Add(n);
                if (depth >= maxDepth || queue.Count > maxNodes * 2) continue;
                AutomationElement child = null;
                try { child = walker.GetFirstChild(el, cr); } catch { child = null; }
                int guard = 0;
                while (child != null && guard++ < 4000)
                {
                    queue.Enqueue(new KeyValuePair<AutomationElement, int>(child, idx));
                    try { child = walker.GetNextSibling(child, cr); } catch { child = null; }
                }
            }
            return nodes;
        }

        // Breadth-first MSAA walk (AccessibleObjectFromWindow → AccessibleChildren),
        // with the IAccessible2 `class` attribute read per full object. Simple
        // children (VARIANT ints) are named through their parent and carry no IA2.
        // `baseIndex` offsets Parent indices so these nodes can follow the UIA
        // nodes in one concatenated list.
        private static List<AxNode> WalkIa2(IntPtr hwnd, int maxNodes, int maxDepth, int budgetMs, bool wantAttrs, int baseIndex, out bool partial)
        {
            partial = false;
            var nodes = new List<AxNode>();
            var sw = Stopwatch.StartNew();
            Accessibility.IAccessible root;
            try
            {
                Guid iid = new Guid("618736E0-3C3D-11CF-810C-00AA00389B71"); // IID_IAccessible
                object accObj;
                int hr = AccessibleObjectFromWindow(hwnd, 0xFFFFFFFC /*OBJID_CLIENT*/, ref iid, out accObj);
                if (hr != 0 || !(accObj is Accessibility.IAccessible)) return nodes;
                root = (Accessibility.IAccessible)accObj;
            }
            catch { return nodes; }
            var queue = new Queue<Ia2Item>();
            queue.Enqueue(new Ia2Item { Acc = root, ChildId = 0, Parent = -1 });
            while (queue.Count > 0)
            {
                if (nodes.Count >= maxNodes || sw.ElapsedMilliseconds > budgetMs) { partial = true; break; }
                var it = queue.Dequeue();
                int depth = it.Parent < 0 ? 0 : nodes[it.Parent - baseIndex].Depth + 1;
                var n = new AxNode { Src = "ia2", Depth = depth, Parent = it.Parent };
                try { n.Name = it.Acc.get_accName(it.ChildId) ?? ""; } catch { }
                try { n.ControlType = RoleText(it.Acc.get_accRole(it.ChildId)); } catch { }
                if (wantAttrs)
                {
                    try
                    {
                        int l, t, w, h;
                        it.Acc.accLocation(out l, out t, out w, out h, it.ChildId);
                        if (w > 0 && h > 0) { n.HasRect = true; n.L = l; n.T = t; n.W = w; n.H = h; }
                    }
                    catch { }
                }
                bool full = (it.ChildId is int) && (int)it.ChildId == 0;
                if (full)
                {
                    // Per node, in its own guard: an object that is not IAccessible2
                    // (native controls) or refuses the call simply has no class.
                    string attrs = null;
                    try { attrs = Ia2Attributes(it.Acc); } catch { attrs = null; }
                    if (attrs != null)
                    {
                        n.Ia2Class = Ia2AttrValue(attrs, "class");
                        if (wantAttrs) n.Ia2Attrs = attrs.Length > 400 ? attrs.Substring(0, 400) : attrs;
                    }
                }
                int idx = baseIndex + nodes.Count;
                nodes.Add(n);
                if (!full || depth >= maxDepth || queue.Count > maxNodes * 2) continue;
                int count = 0;
                try { count = it.Acc.accChildCount; } catch { count = 0; }
                if (count <= 0) continue;
                if (count > 512) count = 512;
                var kids = new object[count];
                int got = 0;
                try { if (AccessibleChildren(it.Acc, 0, count, kids, out got) < 0) got = 0; } catch { got = 0; }
                if (got > count) got = count;
                for (int i = 0; i < got; i++)
                {
                    var k = kids[i];
                    if (k is Accessibility.IAccessible) queue.Enqueue(new Ia2Item { Acc = (Accessibility.IAccessible)k, ChildId = 0, Parent = idx });
                    else if (k is int) queue.Enqueue(new Ia2Item { Acc = it.Acc, ChildId = k, Parent = idx });
                }
            }
            return nodes;
        }

        // The IAccessible2 object-attribute string of an MSAA object, or null when
        // the object is not IAccessible2 / has none. Same QueryService plumbing as
        // Ia2SelRect: the IA2 SERVICE id is IID_IAccessible2 itself, and the
        // interface asked for is IAccessible2 (IID E89F726E-C4F4-4C19-BB19-
        // B647D7FA8478). Only get_attributes is ever called — see IAccessible2Attrs.
        private static string Ia2Attributes(object acc)
        {
            try
            {
                var sp = acc as IServiceProviderCom;
                if (sp == null) return null;
                Guid svc = new Guid("E89F726E-C4F4-4c19-BB19-B647D7FA8478");   // IAccessible2 service id == IID_IAccessible2
                Guid iid = new Guid("E89F726E-C4F4-4c19-BB19-B647D7FA8478");   // IID_IAccessible2
                IntPtr p;
                if (sp.QueryService(ref svc, ref iid, out p) != 0 || p == IntPtr.Zero) return null;
                object obj = Marshal.GetObjectForIUnknown(p);
                Marshal.Release(p);
                var ia2 = obj as IAccessible2Attrs;
                if (ia2 == null) return null;
                string attrs;
                if (ia2.get_attributes(out attrs) != 0) return null;   // S_FALSE = no attributes
                return attrs ?? "";
            }
            catch { return null; }
        }

        // Value of one key in an IA2 attribute string ("key:value;key:value;",
        // with '\' escaping ':' ';' and '\' inside values), or null.
        private static string Ia2AttrValue(string attrs, string key)
        {
            if (string.IsNullOrEmpty(attrs)) return null;
            var sb = new StringBuilder();
            string k = null;
            bool esc = false;
            for (int i = 0; i < attrs.Length; i++)
            {
                char c = attrs[i];
                if (esc) { sb.Append(c); esc = false; continue; }
                if (c == '\\') { esc = true; continue; }
                if (c == ':' && k == null) { k = sb.ToString(); sb.Length = 0; continue; }
                if (c == ';')
                {
                    if (k != null && k == key) return sb.ToString();
                    k = null; sb.Length = 0; continue;
                }
                sb.Append(c);
            }
            if (k != null && k == key) return sb.ToString();
            return null;
        }

        private static readonly Dictionary<int, string> _roleNames = new Dictionary<int, string>();

        // MSAA role → its localized role text ("list item", "push button"), cached.
        // A provider may answer with a string role (custom); that is returned as-is.
        private static string RoleText(object roleObj)
        {
            if (roleObj == null) return "";
            if (roleObj is string) return (string)roleObj;
            int role;
            try { role = Convert.ToInt32(roleObj, CultureInfo.InvariantCulture); } catch { return ""; }
            string s;
            if (_roleNames.TryGetValue(role, out s)) return s;
            try
            {
                var sb = new StringBuilder(64);
                uint n = GetRoleText((uint)role, sb, 64);
                s = n > 0 ? sb.ToString() : role.ToString(CultureInfo.InvariantCulture);
            }
            catch { s = role.ToString(CultureInfo.InvariantCulture); }
            _roleNames[role] = s;
            return s;
        }

        // ── Minimal JSON writer (the helper links no JSON library) ────────────────
        private static void JStr(StringBuilder sb, string s)
        {
            sb.Append('"');
            if (s != null)
            {
                foreach (char c in s)
                {
                    switch (c)
                    {
                        case '"':  sb.Append("\\\""); break;
                        case '\\': sb.Append("\\\\"); break;
                        case '\n': sb.Append("\\n"); break;
                        case '\r': sb.Append("\\r"); break;
                        case '\t': sb.Append("\\t"); break;
                        default:
                            if (c < 0x20) sb.Append("\\u").Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
                            else sb.Append(c);
                            break;
                    }
                }
            }
            sb.Append('"');
        }

        private static void JInt(StringBuilder sb, long v) { sb.Append(v.ToString(CultureInfo.InvariantCulture)); }

        private static void JStrArray(StringBuilder sb, List<string> list)
        {
            sb.Append('[');
            for (int i = 0; i < list.Count; i++) { if (i > 0) sb.Append(','); JStr(sb, list[i]); }
            sb.Append(']');
        }

        private static void JNode(StringBuilder sb, AxNode n)
        {
            sb.Append("{\"src\":"); JStr(sb, n.Src);
            sb.Append(",\"name\":"); JStr(sb, n.Name);
            if (n.Src == "uia")
            {
                sb.Append(",\"className\":"); JStr(sb, n.ClassName);
                sb.Append(",\"automationId\":"); JStr(sb, n.AutomationId);
            }
            sb.Append(",\"controlType\":"); JStr(sb, n.ControlType);
            if (n.Ia2Class != null) { sb.Append(",\"ia2Class\":"); JStr(sb, n.Ia2Class); }
            if (n.Ia2Attrs != null) { sb.Append(",\"ia2Attrs\":"); JStr(sb, n.Ia2Attrs); }
            sb.Append(",\"depth\":"); JInt(sb, n.Depth);
            sb.Append(",\"parent\":"); JInt(sb, n.Parent);
            if (n.HasRect)
            {
                sb.Append(",\"rect\":["); JInt(sb, n.L); sb.Append(','); JInt(sb, n.T);
                sb.Append(','); JInt(sb, n.W); sb.Append(','); JInt(sb, n.H); sb.Append(']');
            }
            sb.Append('}');
        }

        private static void JSnapshot(StringBuilder sb, string kind, IntPtr hwnd, string title, bool partial, int baseIndex, List<AxNode> nodes)
        {
            sb.Append("{\"kind\":"); JStr(sb, kind);
            sb.Append(",\"hwnd\":"); JInt(sb, hwnd.ToInt64());
            sb.Append(",\"title\":"); JStr(sb, title);
            sb.Append(",\"partial\":").Append(partial ? "true" : "false");
            sb.Append(",\"base\":"); JInt(sb, baseIndex);
            sb.Append(",\"count\":"); JInt(sb, nodes.Count);
            sb.Append(",\"nodes\":[");
            for (int i = 0; i < nodes.Count; i++) { if (i > 0) sb.Append(','); JNode(sb, nodes[i]); }
            sb.Append("]}");
        }

        // Chromium builds its accessibility tree LAZILY: nothing below the window
        // exists until a UIA client asks, and the first property read on the
        // window's root element is what switches the provider on — after which
        // the tree fills in over the next few hundred milliseconds. Every speaker
        // target is Chromium-hosted (Zoom's meeting UI, new Teams' WebView2,
        // Slack's Electron, a browser showing Meet), so each command touches the
        // root before its first walk. This is the `tabs` command's wake pattern
        // (root.Current.Name, then a short sleep), shared. Cheap on an already
        // awake tree: one cross-process read plus the sleep.
        private static void WakeA11y(IntPtr hwnd, int settleMs)
        {
            try
            {
                var root = AutomationElement.FromHandle(hwnd);
                if (root != null) { var _ = root.Current.Name; }
            }
            catch { }
            if (settleMs > 0) Thread.Sleep(settleMs);
        }

        // ax-dump <target> [maxNodes=1500] [maxDepth=12] — see the section comment.
        private static int AxDump(string[] args, System.IO.TextWriter o)
        {
            if (args.Length < 2) return 0;
            int maxNodes = ClampInt(ArgInt(args, 2, 1500), 1, 20000);
            int maxDepth = ClampInt(ArgInt(args, 3, 12), 0, 64);
            IntPtr hwnd = FindTargetWindow(args[1]);
            if (hwnd == IntPtr.Zero) { try { Console.Error.WriteLine("ax-dump: no window for " + args[1]); } catch { } return 0; }
            // The title read is the wake-up touch (see WakeA11y); the thin-tree
            // re-walk below is the settle.
            string title = "";
            try { title = AutomationElement.FromHandle(hwnd).Current.Name ?? ""; } catch { }

            // Chromium builds its accessibility tree lazily, on the first client
            // touch (WakeA11y): a thin first walk is a cold provider, not an
            // empty window — walk again.
            bool p1;
            var uia = WalkUia(hwnd, maxNodes, maxDepth, 6000, true, out p1);
            if (uia.Count < 20) { Thread.Sleep(700); uia = WalkUia(hwnd, maxNodes, maxDepth, 6000, true, out p1); }
            var sb = new StringBuilder(64 * 1024);
            JSnapshot(sb, "uia", hwnd, title, p1, 0, uia);
            o.Write(sb.ToString()); o.Write("\n"); o.Flush();

            // The IA2 half on its own line, AFTER the UIA line has left the process:
            // the reader keeps the first line whatever happens to the second.
            bool p2;
            var ia2 = WalkIa2(hwnd, maxNodes, maxDepth, 6000, true, uia.Count, out p2);
            sb.Length = 0;
            JSnapshot(sb, "ia2", hwnd, title, p2, uia.Count, ia2);
            o.Write(sb.ToString()); o.Write("\n"); o.Flush();
            try { Console.Error.WriteLine("ax-dump uia=" + uia.Count + " ia2=" + ia2.Count + (p1 || p2 ? " (partial)" : "")); } catch { }
            return 0;
        }

        // Kinds whose accessible name is a control LABEL, never a participant (the
        // "Mute" button inside a tile). Compared with spaces removed, case-insensitive,
        // so UIA "Button" and MSAA "push button" both land here. Mirrors
        // lib/speakerDrivers/parse.js CONTROL_KINDS — keep the two in step.
        private static readonly HashSet<string> ControlKinds = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "button", "pushbutton", "menubutton", "splitbutton", "popupbutton", "menuitem",
            "checkbox", "checkbutton", "radiobutton", "slider", "spinner", "spinbutton",
            "tab", "tabitem", "pagetab", "hyperlink", "link", "combobox", "dropdown",
            "droplist", "edit", "editabletext", "textfield", "textarea", "searchfield",
            "scrollbar", "image", "graphic", "toggle", "switch", "progressbar",
            "separator", "toolbar", "menubar", "menu",
        };

        private static string NormKind(string kind)
        {
            if (string.IsNullOrEmpty(kind)) return "";
            var sb = new StringBuilder(kind.Length);
            foreach (char c in kind) if (char.IsLetter(c)) sb.Append(char.ToLowerInvariant(c));
            return sb.ToString();
        }

        private static bool HasAnyClass(string ia2Class, string[] wanted)
        {
            if (string.IsNullOrEmpty(ia2Class) || wanted.Length == 0) return false;
            foreach (var tok in ia2Class.Split(new char[] { ' ', '\t' }, StringSplitOptions.RemoveEmptyEntries))
                foreach (var w in wanted) if (tok == w) return true;
            return false;
        }

        // The participant a subtree names: the root's own name always counts (a
        // tile that is itself a button named after its participant); below it,
        // control labels are skipped. Breadth-first, bounded. Null when nothing
        // names it.
        private static string SubtreeName(List<AxNode> nodes, List<int>[] kids, int root)
        {
            var queue = new Queue<int>();
            queue.Enqueue(root);
            int visited = 0;
            while (queue.Count > 0 && visited < 400)
            {
                int i = queue.Dequeue();
                visited++;
                var n = nodes[i];
                if (n.Name.Length > 0 && (i == root || !ControlKinds.Contains(NormKind(n.ControlType)))) return n.Name;
                var c = kids[i];
                if (c != null) foreach (var k in c) queue.Enqueue(k);
            }
            return null;
        }

        // The participant a subtree names by the participant regex, or null when
        // nothing matches. Every name is tried, control labels included: the regex
        // is explicit, and Meet names a tile only on its button ("More options for
        // Dana Ruiz").
        private static string SubtreeMatch(List<AxNode> nodes, List<int>[] kids, int root, Regex participant)
        {
            var queue = new Queue<int>();
            queue.Enqueue(root);
            int visited = 0;
            while (queue.Count > 0 && visited < 400)
            {
                int i = queue.Dequeue();
                visited++;
                var n = nodes[i];
                if (n.Name.Length > 0)
                {
                    Match m = null;
                    try { m = participant.Match(n.Name); } catch { m = null; }
                    if (m != null && m.Success) { var who = NameFromMatch(n.Name, m); return who.Length > 0 ? who : n.Name; }
                }
                var c = kids[i];
                if (c != null) foreach (var k in c) queue.Enqueue(k);
            }
            return null;
        }

        // Whose tile a speaking marker is on: the node's own subtree, then its
        // parent's. A participant regex match in either decides; with none, the
        // first name, the same way, so a marker on a people-panel row is still
        // named. Mirrors lib/speakerDrivers/parse.js _tileName.
        private static string TileName(List<AxNode> nodes, List<int>[] kids, int i, Regex participant)
        {
            int parent = nodes[i].Parent;
            bool hasParent = parent >= 0 && parent < nodes.Count;
            string who = null;
            if (participant != null)
            {
                who = SubtreeMatch(nodes, kids, i, participant);
                if (who == null && hasParent) who = SubtreeMatch(nodes, kids, parent, participant);
                if (who != null) return who;
            }
            who = SubtreeName(nodes, kids, i);
            if (who == null && hasParent) who = SubtreeName(nodes, kids, parent);
            return who;
        }

        // Capture group 1 names the participant; without one, the matched text is
        // cut out of the accessible name and the remainder is the name.
        private static string NameFromMatch(string name, Match m)
        {
            if (m.Groups.Count > 1 && m.Groups[1].Success) return m.Groups[1].Value.Trim();
            var rest = name.Substring(0, m.Index) + " " + name.Substring(m.Index + m.Length);
            return Regex.Replace(rest, "\\s+", " ").Trim();
        }

        private static void AddName(List<string> list, string name)
        {
            if (string.IsNullOrEmpty(name)) return;
            var t = name.Trim();
            if (t.Length == 0) return;
            foreach (var s in list) if (string.Equals(s, t, StringComparison.OrdinalIgnoreCase)) return;
            list.Add(t);
        }

        // One speaker sample as a JSON line, or null when the window yields no tree:
        //   {"t":ms,"walk":"uia"|"ia2","nodes":n,"partial":b,
        //    "participants":[{"name":..,"via":"list"|"regex"}],
        //    "speaking":[..]|null,"muted":[..],"matched":{"byClass":n,"byRegex":n,"unnamed":n}}
        // `speaking` is null when NO indicator is configured (no classes, no
        // speaking regex) — silence and "cannot tell" must stay distinguishable.
        // Names are raw; the desktop side normalises them ("(Host, me)" etc.).
        private static string SpeakerSample(IntPtr hwnd, SpeakerOpts op, long tMs)
        {
            bool partial;
            bool useIa2 = op.Classes.Length > 0;
            List<AxNode> nodes = useIa2
                ? WalkIa2(hwnd, op.MaxNodes, op.MaxDepth, op.BudgetMs, false, 0, out partial)
                : WalkUia(hwnd, op.MaxNodes, op.MaxDepth, op.BudgetMs, false, out partial);
            if (nodes.Count == 0) return null;

            var kids = new List<int>[nodes.Count];
            for (int i = 0; i < nodes.Count; i++)
            {
                int p = nodes[i].Parent;
                if (p >= 0 && p < nodes.Count) { if (kids[p] == null) kids[p] = new List<int>(); kids[p].Add(i); }
            }
            var kindSet = new HashSet<string>();
            foreach (var k in op.Kinds) kindSet.Add(NormKind(k));

            var listNames = new List<string>();
            var regexNames = new List<string>();
            var speaking = new List<string>();
            var muted = new List<string>();
            int byClass = 0, byRegex = 0, unnamed = 0;

            for (int i = 0; i < nodes.Count; i++)
            {
                var n = nodes[i];
                if (useIa2 && n.Ia2Class != null && HasAnyClass(n.Ia2Class, op.Classes))
                {
                    byClass++;
                    // The marker sits on the tile, on the name, or on an indicator
                    // beside the name: own subtree first, then the parent's.
                    string who = TileName(nodes, kids, i, op.Participant);
                    if (who != null) AddName(speaking, who); else unnamed++;
                }
                if (n.Name.Length == 0) continue;
                if (op.Speaking != null)
                {
                    Match m = null;
                    try { m = op.Speaking.Match(n.Name); } catch { m = null; }
                    if (m != null && m.Success) { byRegex++; var who = NameFromMatch(n.Name, m); if (who.Length > 0) AddName(speaking, who); else unnamed++; }
                }
                if (op.Muted != null)
                {
                    Match m = null;
                    try { m = op.Muted.Match(n.Name); } catch { m = null; }
                    if (m != null && m.Success) { byRegex++; var who = NameFromMatch(n.Name, m); if (who.Length > 0) AddName(muted, who); else unnamed++; }
                }
                // Both, not one or the other: the pattern finds the people shown
                // as tiles, the list-item heuristic the ones a people panel lists.
                // A node the pattern matched is not read a second time as a list
                // item. Mirrors lib/speakerDrivers/parse.js sampleFromNodes.
                bool byPattern = false;
                if (op.Participant != null)
                {
                    Match m = null;
                    try { m = op.Participant.Match(n.Name); } catch { m = null; }
                    if (m != null && m.Success) { byPattern = true; var who = NameFromMatch(n.Name, m); AddName(regexNames, who.Length > 0 ? who : n.Name); }
                }
                if (!byPattern && kindSet.Contains(NormKind(n.ControlType)) && n.Name.Length <= 120)
                {
                    AddName(listNames, n.Name);
                }
            }

            var sb = new StringBuilder(4096);
            sb.Append("{\"t\":"); JInt(sb, tMs);
            sb.Append(",\"walk\":").Append(useIa2 ? "\"ia2\"" : "\"uia\"");
            sb.Append(",\"nodes\":"); JInt(sb, nodes.Count);
            sb.Append(",\"partial\":").Append(partial ? "true" : "false");
            sb.Append(",\"participants\":[");
            bool first = true;
            foreach (var nm in listNames) { if (!first) sb.Append(','); first = false; sb.Append("{\"name\":"); JStr(sb, nm); sb.Append(",\"via\":\"list\"}"); }
            foreach (var nm in regexNames) { if (!first) sb.Append(','); first = false; sb.Append("{\"name\":"); JStr(sb, nm); sb.Append(",\"via\":\"regex\"}"); }
            sb.Append("],\"speaking\":");
            if (useIa2 || op.Speaking != null) JStrArray(sb, speaking); else sb.Append("null");
            sb.Append(",\"muted\":"); JStrArray(sb, muted);
            sb.Append(",\"matched\":{\"byClass\":"); JInt(sb, byClass);
            sb.Append(",\"byRegex\":"); JInt(sb, byRegex);
            sb.Append(",\"unnamed\":"); JInt(sb, unnamed);
            sb.Append("}}");
            return sb.ToString();
        }

        // speakers <target> [speakingRegex] [mutedRegex] [classes] [participantRegex]
        //          [maxNodes] [maxDepth] [budgetMs] [participantKinds]
        private static int Speakers(string[] args, System.IO.TextWriter o)
        {
            if (args.Length < 2) return 0;
            var op = ParseSpeakerOpts(args, 2);
            IntPtr hwnd = FindTargetWindow(args[1]);
            if (hwnd == IntPtr.Zero) return 0;
            // A one-shot is a fresh process, so the provider may be cold: wake it
            // and give it a moment. 250 ms keeps the command inside the caller's
            // 1400 ms one-shot timeout with the 600–700 ms walk budget.
            WakeA11y(hwnd, 250);
            string line = SpeakerSample(hwnd, op, 0);
            if (line != null) o.Write(line);
            return 0;
        }

        // Set by the stdin watcher thread when the parent closes our stdin (or dies:
        // the pipe closes with it). volatile: written on one thread, read on another.
        private static volatile bool _watchStop;

        // speakers-watch <target> [intervalMs=800] [...same args as speakers]
        private static int SpeakersWatch(string[] args, System.IO.TextWriter o)
        {
            if (args.Length < 2) return 0;
            int interval = ClampInt(ArgInt(args, 2, 800), 200, 10000);
            var op = ParseSpeakerOpts(args, 3);
            _watchStop = false;
            var stdinThread = new Thread(() =>
            {
                try { while (Console.In.ReadLine() != null) { } } catch { }
                _watchStop = true;
            });
            stdinThread.IsBackground = true;
            stdinThread.Start();

            var sw = Stopwatch.StartNew();
            IntPtr hwnd = IntPtr.Zero;
            bool refind = true;
            while (!_watchStop)
            {
                long t0 = sw.ElapsedMilliseconds;
                string line;
                try
                {
                    // A lost window is looked up again on the next tick: the meeting
                    // window can be re-created (pop-out, screen share layout) with a
                    // new title while the call is still on.
                    if (refind || hwnd == IntPtr.Zero)
                    {
                        hwnd = FindTargetWindow(args[1]);
                        refind = false;
                        // Once per (re)acquired window: wake the Chromium provider
                        // so the first tick is not a thin tree misread as silence.
                        if (hwnd != IntPtr.Zero) WakeA11y(hwnd, 300);
                    }
                    if (hwnd == IntPtr.Zero) { line = "{\"t\":" + t0.ToString(CultureInfo.InvariantCulture) + ",\"error\":\"no-window\"}"; refind = true; }
                    else
                    {
                        line = SpeakerSample(hwnd, op, t0);
                        if (line == null) { line = "{\"t\":" + t0.ToString(CultureInfo.InvariantCulture) + ",\"error\":\"no-tree\"}"; refind = true; }
                    }
                }
                catch (Exception ex)
                {
                    var eb = new StringBuilder();
                    eb.Append("{\"t\":"); JInt(eb, t0); eb.Append(",\"error\":"); JStr(eb, ex.GetType().Name); eb.Append('}');
                    line = eb.ToString();
                    refind = true;
                }
                try { o.Write(line); o.Write("\n"); o.Flush(); }
                catch { break; }   // stdout gone = parent gone
                long spent = sw.ElapsedMilliseconds - t0;
                long wait = interval - spent;
                if (wait < 50) wait = 50;
                for (long w = 0; w < wait && !_watchStop; w += 50) Thread.Sleep(50);
            }
            return 0;
        }

        // ── Who is using the microphone (meeting detection, 2026-11-16) ─────────
        //
        // The meeting detector asked the registry's privacy "ConsentStore" which
        // apps have the mic (LastUsedTimeStop == 0). On a tester's Windows 11 PC
        // that store had not been written since 2026-10-14: QuickMind's own entry
        // said it last used the mic a month before a dictation that morning, and
        // the one "in use" entry was a Medal version long since replaced, left at 0
        // by a crash. So no call ever counted as a meeting (no prompt), and a
        // recording's "is the call still going?" check said no and stopped it.
        //
        // This asks the audio engine itself: every ACTIVE capture endpoint, every
        // session on it in the Active state (a stream that is running, not merely
        // open), and the program behind it. A browser or WebView call runs its
        // audio in a child process (Chrome's audio service, Teams' msedgewebview2),
        // so each program is written with its parents: "child>parent>grandparent",
        // and the caller matches the meeting app anywhere in the chain.
        private static string MicUsersLine(long t)
        {
            var sb = new StringBuilder();
            sb.Append("{\"t\":"); JInt(sb, t);
            try
            {
                var apps = MicUsers();
                sb.Append(",\"apps\":[");
                for (int i = 0; i < apps.Count; i++) { if (i > 0) sb.Append(','); JStr(sb, apps[i]); }
                sb.Append(']');
            }
            catch (Exception ex) { sb.Append(",\"error\":"); JStr(sb, ex.GetType().Name + ": " + ex.Message); }
            sb.Append('}');
            return sb.ToString();
        }

        private static List<string> MicUsers()
        {
            var seen = new HashSet<int>();
            var parents = ParentMap();
            var outList = new List<string>();
            var enumerator = (IMMDeviceEnumerator)new MMDeviceEnumeratorCom();
            try
            {
                IMMDeviceCollection devices;
                Marshal.ThrowExceptionForHR(enumerator.EnumAudioEndpoints(1 /* eCapture */, 1 /* DEVICE_STATE_ACTIVE */, out devices));
                uint count;
                Marshal.ThrowExceptionForHR(devices.GetCount(out count));
                for (uint d = 0; d < count; d++)
                {
                    IMMDevice dev;
                    if (devices.Item(d, out dev) != 0 || dev == null) continue;
                    try
                    {
                        object mgrObj;
                        var iid = typeof(IAudioSessionManager2).GUID;
                        if (dev.Activate(ref iid, 23 /* CLSCTX_ALL */, IntPtr.Zero, out mgrObj) != 0 || mgrObj == null) continue;
                        var mgr = (IAudioSessionManager2)mgrObj;
                        IAudioSessionEnumerator sessions;
                        if (mgr.GetSessionEnumerator(out sessions) != 0 || sessions == null) continue;
                        int n;
                        if (sessions.GetCount(out n) != 0) continue;
                        for (int i = 0; i < n; i++)
                        {
                            IAudioSessionControl ctl;
                            if (sessions.GetSession(i, out ctl) != 0 || ctl == null) continue;
                            int state;
                            if (ctl.GetState(out state) != 0 || state != 1 /* AudioSessionStateActive */) continue;
                            var ctl2 = ctl as IAudioSessionControl2;
                            if (ctl2 == null) continue;
                            uint pid;
                            if (ctl2.GetProcessId(out pid) != 0 || pid == 0) continue;
                            if (!seen.Add((int)pid)) continue;
                            outList.Add(ProcessChain((int)pid, parents));
                        }
                    }
                    finally { Marshal.ReleaseComObject(dev); }
                }
            }
            finally { Marshal.ReleaseComObject(enumerator); }
            return outList;
        }

        // "path>parentPath>grandparentPath" (up to three), the path where Windows
        // lets us read it, else the bare pid.
        private static string ProcessChain(int pid, Dictionary<int, int> parents)
        {
            var parts = new List<string>();
            int cur = pid;
            for (int depth = 0; depth < 3 && cur > 4; depth++)
            {
                parts.Add(ProcessPath(cur) ?? ("pid " + cur.ToString(CultureInfo.InvariantCulture)));
                int parent;
                if (!parents.TryGetValue(cur, out parent) || parent == cur) break;
                cur = parent;
            }
            return string.Join(">", parts.ToArray());
        }

        private static string ProcessPath(int pid)
        {
            IntPtr ph = OpenProcess(0x1000 /* PROCESS_QUERY_LIMITED_INFORMATION */, false, pid);
            if (ph == IntPtr.Zero) return null;
            try
            {
                var sb = new StringBuilder(1024);
                int sz = sb.Capacity;
                return QueryFullProcessImageName(ph, 0, sb, ref sz) ? sb.ToString() : null;
            }
            finally { CloseHandle(ph); }
        }

        private static Dictionary<int, int> ParentMap()
        {
            var map = new Dictionary<int, int>();
            IntPtr snap = CreateToolhelp32Snapshot(0x2 /* TH32CS_SNAPPROCESS */, 0);
            if (snap == IntPtr.Zero || snap == new IntPtr(-1)) return map;
            try
            {
                var e = new PROCESSENTRY32W();
                e.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W));
                if (!Process32FirstW(snap, ref e)) return map;
                do { map[(int)e.th32ProcessID] = (int)e.th32ParentProcessID; } while (Process32NextW(snap, ref e));
            }
            finally { CloseHandle(snap); }
            return map;
        }

        private static volatile bool _micWatchStop;
        private static int MicWatch(string[] args, System.IO.TextWriter o)
        {
            int interval = ClampInt(ArgInt(args, 1, 2000), 500, 10000);
            _micWatchStop = false;
            var stdinThread = new Thread(() =>
            {
                try { while (Console.In.ReadLine() != null) { } } catch { }
                _micWatchStop = true;
            });
            stdinThread.IsBackground = true;
            stdinThread.Start();
            var sw = Stopwatch.StartNew();
            while (!_micWatchStop)
            {
                long t0 = sw.ElapsedMilliseconds;
                try { o.Write(MicUsersLine(t0)); o.Write("\n"); o.Flush(); }
                catch { break; }   // stdout gone = parent gone
                long wait = interval - (sw.ElapsedMilliseconds - t0);
                if (wait < 100) wait = 100;
                for (long w = 0; w < wait && !_micWatchStop; w += 50) Thread.Sleep(50);
            }
            return 0;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct PROCESSENTRY32W
        {
            public uint dwSize, cntUsage, th32ProcessID;
            public IntPtr th32DefaultHeapID;
            public uint th32ModuleID, cntThreads, th32ParentProcessID;
            public int pcPriClassBase;
            public uint dwFlags;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile;
        }
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr CreateToolhelp32Snapshot(uint dwFlags, uint th32ProcessID);
        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool Process32FirstW(IntPtr hSnapshot, ref PROCESSENTRY32W lppe);
        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool Process32NextW(IntPtr hSnapshot, ref PROCESSENTRY32W lppe);

        // Core Audio (mmdeviceapi.h, audiopolicy.h). Only the vtable slots used
        // are called; every slot before them is declared, in order.
        [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
        private class MMDeviceEnumeratorCom { }

        [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IMMDeviceEnumerator
        {
            [PreserveSig] int EnumAudioEndpoints(int dataFlow, int stateMask, out IMMDeviceCollection devices);
        }

        [ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IMMDeviceCollection
        {
            [PreserveSig] int GetCount(out uint count);
            [PreserveSig] int Item(uint index, out IMMDevice device);
        }

        [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IMMDevice
        {
            [PreserveSig] int Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object iface);
        }

        [ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IAudioSessionManager2
        {
            [PreserveSig] int GetAudioSessionControl(IntPtr sessionGuid, int flags, out IntPtr control);   // IAudioSessionManager
            [PreserveSig] int GetSimpleAudioVolume(IntPtr sessionGuid, int flags, out IntPtr volume);
            [PreserveSig] int GetSessionEnumerator(out IAudioSessionEnumerator sessions);
        }

        [ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IAudioSessionEnumerator
        {
            [PreserveSig] int GetCount(out int count);
            [PreserveSig] int GetSession(int index, out IAudioSessionControl session);
        }

        [ComImport, Guid("F4B1A599-7266-4319-A8CA-E70ACB11E8CD"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IAudioSessionControl
        {
            [PreserveSig] int GetState(out int state);
        }

        [ComImport, Guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IAudioSessionControl2
        {
            // IAudioSessionControl's nine, then IAudioSessionControl2's own.
            [PreserveSig] int GetState(out int state);
            [PreserveSig] int GetDisplayName(out IntPtr name);
            [PreserveSig] int SetDisplayName(IntPtr name, IntPtr eventContext);
            [PreserveSig] int GetIconPath(out IntPtr path);
            [PreserveSig] int SetIconPath(IntPtr path, IntPtr eventContext);
            [PreserveSig] int GetGroupingParam(out Guid groupingId);
            [PreserveSig] int SetGroupingParam(ref Guid groupingId, IntPtr eventContext);
            [PreserveSig] int RegisterAudioSessionNotification(IntPtr client);
            [PreserveSig] int UnregisterAudioSessionNotification(IntPtr client);
            [PreserveSig] int GetSessionIdentifier(out IntPtr id);
            [PreserveSig] int GetSessionInstanceIdentifier(out IntPtr id);
            [PreserveSig] int GetProcessId(out uint pid);
        }

        // ── P/Invoke ─────────────────────────────────────────────────────────────
        [StructLayout(LayoutKind.Sequential)]
        private struct RECT { public int L, T, R, B; }
        // Editability via MSAA (Chromium/Electron contenteditable detection).
        [StructLayout(LayoutKind.Sequential)]
        private struct GUITHREADINFO_E
        {
            public int cbSize;
            public uint flags;
            public IntPtr hwndActive, hwndFocus, hwndCapture, hwndMenuOwner, hwndMoveSize, hwndCaret;
            public int rcLeft, rcTop, rcRight, rcBottom;
        }
        [DllImport("user32.dll")]
        private static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")]
        private static extern uint GetWindowThreadProcessId(IntPtr hWnd, IntPtr lpdwProcessId);
        [DllImport("user32.dll")]
        private static extern bool GetGUIThreadInfo(uint idThread, ref GUITHREADINFO_E lpgui);
        [DllImport("oleacc.dll")]
        private static extern int AccessibleObjectFromWindow(IntPtr hwnd, uint dwId, ref Guid riid, [MarshalAs(UnmanagedType.Interface)] out object ppvObject);
        [DllImport("oleacc.dll")]
        private static extern int AccessibleObjectFromPoint(POINT ptScreen, [MarshalAs(UnmanagedType.Interface)] out Accessibility.IAccessible ppacc, [MarshalAs(UnmanagedType.Struct)] out object pvarChild);
        // Speaker observation (WalkIa2): children of an MSAA object as VARIANTs —
        // an IAccessible for a full object, an int child id for a simple element.
        // Same signature WinForms' own AccessibleObject uses for this call.
        [DllImport("oleacc.dll")]
        private static extern int AccessibleChildren(Accessibility.IAccessible paccContainer, int iChildStart, int cChildren, [Out] object[] rgvarChildren, out int pcObtained);
        // ROLE_SYSTEM_* → localized role text ("list item"). Unicode entry point.
        [DllImport("oleacc.dll", CharSet = CharSet.Unicode)]
        private static extern uint GetRoleText(uint lRole, StringBuilder lpszRole, uint cchRoleMax);
        [StructLayout(LayoutKind.Sequential)]
        private struct POINT { public int X, Y; }
        [DllImport("user32.dll")]
        private static extern bool ClientToScreen(IntPtr hWnd, ref POINT lpPoint);
        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);
        [DllImport("user32.dll")]
        private static extern bool IsIconic(IntPtr hWnd);
        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool SetProcessDpiAwarenessContext(IntPtr value);
        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        // DPI AWARENESS — ONLY for the capture commands. A DPI-unaware process is
        // handed scaled-down window rects (GetWindowRect) while PrintWindow draws
        // at full pixel size, so on a 125-150% display every window capture was
        // its top-left part; CopyFromScreen's region was likewise virtualised.
        // Deliberately NOT process-wide at Main: the selection/caret/findtext
        // rect commands return coordinates the JS side already maps from today's
        // (unaware) space — changing that space would move the Quick Dot.
        // Each command is its own short-lived process, so setting it here affects
        // only that capture. Per-monitor v2 (-4) on Windows 10 1703+, else
        // system-aware.
        [DllImport("user32.dll")]
        private static extern IntPtr GetWindowDpiAwarenessContext(IntPtr hwnd);
        [DllImport("user32.dll")]
        private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr dpiContext);

        // This THREAD takes the target window's own DPI awareness (Windows 10
        // 1607+), else the process-wide per-monitor setting below.
        private static void MatchWindowDpiContext(IntPtr h)
        {
            try
            {
                var ctx = GetWindowDpiAwarenessContext(h);
                if (ctx != IntPtr.Zero && SetThreadDpiAwarenessContext(ctx) != IntPtr.Zero) return;
            }
            catch (EntryPointNotFoundException) { }
            catch { }
            EnsurePerMonitorDpiAware();
        }

        private static void EnsurePerMonitorDpiAware()
        {
            try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch (EntryPointNotFoundException) { }
            catch { }
            try { SetProcessDPIAware(); } catch { }
        }
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, int dwProcessId);
        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool QueryFullProcessImageName(IntPtr hProcess, int dwFlags, StringBuilder lpExeName, ref int lpdwSize);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr hObject);
        [DllImport("user32.dll", SetLastError = true)]
        private static extern IntPtr SendMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
        [DllImport("user32.dll", SetLastError = true, EntryPoint = "GetClassLongPtrW")]
        private static extern IntPtr GetClassLongPtr(IntPtr hWnd, int nIndex);

        // ── Shell-icon (authoritative app-list icon) interop ──────────────────────
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetApplicationUserModelId(IntPtr hProcess, ref uint AppModelIDLength, StringBuilder sbAppUserModelID);
        [DllImport("ole32.dll")]
        private static extern int CoInitializeEx(IntPtr pvReserved, uint dwCoInit);
        [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
        private static extern void SHCreateItemFromParsingName(
            [MarshalAs(UnmanagedType.LPWStr)] string pszPath, IntPtr pbc,
            ref Guid riid, [MarshalAs(UnmanagedType.Interface)] out IShellItemImageFactory ppv);

        private static Guid IID_IShellItemImageFactory = new Guid("bcc18b79-ba16-442f-80c4-8a59c30c463b");

        [ComImport, Guid("bcc18b79-ba16-442f-80c4-8a59c30c463b"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IShellItemImageFactory
        {
            [PreserveSig] int GetImage(SIZE size, int flags, out IntPtr phbm);
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct SIZE { public int cx; public int cy; public SIZE(int x, int y) { cx = x; cy = y; } }

        [StructLayout(LayoutKind.Sequential)]
        private struct BITMAP { public int bmType, bmWidth, bmHeight, bmWidthBytes; public ushort bmPlanes, bmBitsPixel; public IntPtr bmBits; }

        [StructLayout(LayoutKind.Sequential)]
        private struct BITMAPINFOHEADER
        {
            public uint biSize; public int biWidth, biHeight; public ushort biPlanes, biBitCount;
            public uint biCompression, biSizeImage; public int biXPelsPerMeter, biYPelsPerMeter; public uint biClrUsed, biClrImportant;
        }

        [DllImport("gdi32.dll")]
        private static extern int GetObject(IntPtr h, int c, ref BITMAP pv);
        [DllImport("gdi32.dll")]
        private static extern IntPtr CreateCompatibleDC(IntPtr hdc);
        [DllImport("gdi32.dll")]
        private static extern int GetDIBits(IntPtr hdc, IntPtr hbm, uint start, uint cLines, byte[] lpvBits, ref BITMAPINFOHEADER lpbi, uint usage);
        [DllImport("gdi32.dll")]
        private static extern bool DeleteDC(IntPtr hdc);
        [DllImport("gdi32.dll")]
        private static extern bool DeleteObject(IntPtr ho);
    }

    // ── IAccessible2 COM interop (selection geometry in Chromium/Electron) ──────────
    // Named IServiceProviderCom (not IServiceProvider) to avoid clashing with
    // System.IServiceProvider.
    [ComImport, Guid("6D5140C1-7436-11CE-8034-00AA006009FA"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IServiceProviderCom
    {
        [PreserveSig] int QueryService(ref Guid guidService, ref Guid riid, out IntPtr ppvObject);
    }

    // IAccessibleText — only the vtable up to get_selection is declared (in exact IDL
    // order); methods past it are unused so omitted.
    [ComImport, Guid("24FD2FFB-3AAD-4a08-8335-A3AD89C0FB4B"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IAccessibleText
    {
        [PreserveSig] int addSelection(int startOffset, int endOffset);
        [PreserveSig] int get_attributes(int offset, out int startOffset, out int endOffset, [MarshalAs(UnmanagedType.BStr)] out string textAttributes);
        [PreserveSig] int get_caretOffset(out int offset);
        [PreserveSig] int get_characterExtents(int offset, int coordType, out int x, out int y, out int width, out int height);
        [PreserveSig] int get_nSelections(out int nSelections);
        [PreserveSig] int get_offsetAtPoint(int x, int y, int coordType, out int offset);
        [PreserveSig] int get_selection(int selectionIndex, out int startOffset, out int endOffset);
    }

    // IAccessibleHypertext (uuid 6B4F8BBF-F1F2-418a-B35E-A195BC4103B9) : IAccessibleText.
    // The CLR builds a [ComImport] vtable from THIS interface's members only (see
    // IAccessible2Attrs below), so all 19 IAccessibleText members come first, in
    // AccessibleText.idl order — placeholders for the ones never called — then its
    // own three, in AccessibleHypertext.idl order.
    [ComImport, Guid("6B4F8BBF-F1F2-418a-B35E-A195BC4103B9"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IAccessibleHypertext
    {
        void _addSelection();
        void _attributes();
        void _caretOffset();
        [PreserveSig] int get_characterExtents(int offset, int coordType, out int x, out int y, out int width, out int height);
        [PreserveSig] int get_nSelections(out int nSelections);
        void _offsetAtPoint();
        [PreserveSig] int get_selection(int selectionIndex, out int startOffset, out int endOffset);
        [PreserveSig] int get_text(int startOffset, int endOffset, [MarshalAs(UnmanagedType.BStr)] out string text);
        void _textBeforeOffset(); void _textAfterOffset(); void _textAtOffset();
        void _removeSelection(); void _setCaretOffset(); void _setSelection();
        [PreserveSig] int get_nCharacters(out int nCharacters);
        void _scrollSubstringTo(); void _scrollSubstringToPoint(); void _newText(); void _oldText();
        [PreserveSig] int get_nHyperlinks(out int hyperlinkCount);
        [PreserveSig] int get_hyperlink(int index, [MarshalAs(UnmanagedType.IUnknown)] out object hyperlink);
        [PreserveSig] int get_hyperlinkIndex(int charIndex, out int hyperlinkIndex);
    }

    // IAccessible2 — used by the speaker-observation commands for ONE member,
    // get_attributes, which is how Chromium exposes an element's HTML class
    // ("class:kssMZb;id:…;tag:div;").
    //
    // IID_IAccessible2 = E89F726E-C4F4-4C19-BB19-B647D7FA8478.
    // Reference: the IAccessible2 1.3 IDL, api/Accessible2.idl in
    // https://github.com/LinuxA11y/IAccessible2 —
    //   interface IAccessible2 : IAccessible { nRelations, relation, relations,
    //   role, scrollTo, scrollToPoint, groupPosition, states, extendedRole,
    //   localizedExtendedRole, nExtendedStates, extendedStates,
    //   localizedExtendedStates, uniqueID, windowHandle, indexInParent, locale,
    //   attributes }  — 18 members, attributes LAST.
    // and IAccessible from the Windows SDK's oleacc.idl —
    //   interface IAccessible : IDispatch { accParent, accChildCount, accChild,
    //   accName, accValue, accDescription, accRole, accState, accHelp,
    //   accHelpTopic, accKeyboardShortcut, accFocus, accSelection,
    //   accDefaultAction, accSelect, accLocation, accNavigate, accHitTest,
    //   accDoDefaultAction, put_accName, put_accValue }  — 21 members.
    //
    // WHY IT IS DECLARED THIS WAY. The CLR lays a [ComImport] interface's vtable
    // out from the members declared IN THIS INTERFACE ONLY: a C# base interface
    // contributes NO slots, so `IAccessible2 : Accessibility.IAccessible` would
    // put get_attributes 21 slots too early and read another method's result as
    // a BSTR — silently, no exception. Hence every IAccessible member is listed
    // here first, as a placeholder (a slot is a slot; signatures matter only for
    // members that are called, and these never are), then the 17 IAccessible2
    // members that precede get_attributes, in IDL order. InterfaceIsDual, not
    // InterfaceIsIDispatch: the latter would route the call through
    // IDispatch::Invoke instead of the vtable. Dual reserves the 3 IUnknown + 4
    // IDispatch slots, so get_attributes lands at vtable index 7+21+17 = 45.
    // Same shape as IAccessibleText above: exact IDL order, unused tail omitted.
    [ComImport, Guid("E89F726E-C4F4-4C19-BB19-B647D7FA8478"), InterfaceType(ComInterfaceType.InterfaceIsDual)]
    internal interface IAccessible2Attrs
    {
        // IAccessible (21 slots, oleacc.idl order) — placeholders, never called.
        void _accParent(); void _accChildCount(); void _accChild(); void _accName();
        void _accValue(); void _accDescription(); void _accRole(); void _accState();
        void _accHelp(); void _accHelpTopic(); void _accKeyboardShortcut(); void _accFocus();
        void _accSelection(); void _accDefaultAction(); void _accSelect(); void _accLocation();
        void _accNavigate(); void _accHitTest(); void _accDoDefaultAction(); void _put_accName();
        void _put_accValue();
        // IAccessible2 (Accessible2.idl order) — the 17 members before attributes.
        void _nRelations(); void _relation(); void _relations(); void _role();
        void _scrollTo(); void _scrollToPoint(); void _groupPosition(); void _states();
        void _extendedRole(); void _localizedExtendedRole(); void _nExtendedStates();
        void _extendedStates(); void _localizedExtendedStates(); void _uniqueID();
        void _windowHandle(); void _indexInParent(); void _locale();
        // [propget] HRESULT attributes([out, retval] BSTR *attributes);
        [PreserveSig] int get_attributes([MarshalAs(UnmanagedType.BStr)] out string attributes);
    }
}
