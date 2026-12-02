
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
using System.Windows.Automation.Text;
using System.Xml;
using Accessibility;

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
                    case "mic-users":     o.Write(MicUsersLine(0)); o.Write("\n"); return 0;
                    case "mic-watch":     return MicWatch(args, o);
                    case "caps":          o.Write("dpi-capture\nmic-users\n"); return 0;
                    default:              return 2;
                }
            }
            catch
            {
                return 0;
            }
        }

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
                    Guid iid = new Guid("618736E0-3C3D-11CF-810C-00AA00389B71");
                    object accObj;
                    int hr = AccessibleObjectFromWindow(focusHwnd, 0xFFFFFFFC, ref iid, out accObj);
                    if (hr == 0 && accObj is IAccessible)
                    {
                        var leaf = (IAccessible)accObj;
                        object focus = null;
                        try { focus = leaf.accFocus; } catch { }
                        bool foundFocus = focus != null;
                        int guard = 0;
                        while (focus is IAccessible && guard++ < 24)
                        {
                            leaf = (IAccessible)focus;
                            focus = null;
                            try { focus = leaf.accFocus; } catch { }
                        }
                        object childId = (focus == null || focus is IAccessible) ? (object)0 : focus;
                        int state = 0, role = -1;
                        try { state = Convert.ToInt32(leaf.get_accState(childId)); } catch { }
                        try { role = Convert.ToInt32(leaf.get_accRole(childId)); } catch { }
                        bool readOnly  = (state & 0x40) != 0;
                        bool focusable = (state & 0x00100000) != 0;
                        bool roleIsTextLike = role == 15 || role == 42 || role == 46;
                        if (foundFocus && !readOnly && roleIsTextLike) editable = true;
                        diag = "msaa role=" + role + " state=0x" + state.ToString("X") + " ro=" + readOnly + " foc=" + focusable;
                    }
                    else diag = "msaa hr=" + hr;
                }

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

        private const int MaxOccurrences = 60;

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
                        best = docRange.FindText(cand, true, false);
                        if (best != null) seen = 1;
                    }
                    else
                    {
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

        private const int Ia2Attempts = 5;
        private const int Ia2RetryMs = 120;
        private const int RoleSystemDocument = 0x0F;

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

        [System.Runtime.ExceptionServices.HandleProcessCorruptedStateExceptions, System.Security.SecurityCritical]
        private static string _ia2Once(out string diag, out bool cold)
        {
            string rect = null;
            diag = "ia2"; cold = false;
            try
            {
                Accessibility.IAccessible acc = _focusedLeaf();
                if (acc == null) { diag = "ia2 no-focus"; return null; }

                IAccessibleHypertext top = null, focused = null;
                int bestLen = -1, levels = 0;
                bool document = false;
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
                    cold = focused != null && !document;
                    diag = "ia2 no-selection (nodes=" + nodes + " levels=" + levels + " walk=" + walk.ToString().Trim() + ")";
                    return null;
                }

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

        private static IAccessibleHypertext _hypertextOf(object acc)
        {
            var sp = acc as IServiceProviderCom;
            if (sp == null) return null;
            Guid svc = new Guid("E89F726E-C4F4-4c19-BB19-B647D7FA8478");
            Guid iid = new Guid("6B4F8BBF-F1F2-418a-B35E-A195BC4103B9");
            IntPtr p;
            if (sp.QueryService(ref svc, ref iid, out p) != 0 || p == IntPtr.Zero) return null;
            try { return Marshal.GetObjectForIUnknown(p) as IAccessibleHypertext; }
            finally { Marshal.Release(p); }
        }

        private static IAccessibleHypertext _childAt(IAccessibleHypertext ht, int linkIndex)
        {
            object link;
            if (linkIndex < 0 || ht.get_hyperlink(linkIndex, out link) != 0 || link == null) return null;
            return link as IAccessibleHypertext;
        }

        private const int MaxIa2Nodes = 400;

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
                int n, cs, ce;
                if (child.get_nSelections(out n) == 0 && n > 0 && child.get_selection(0, out cs, out ce) == 0 && ce != cs)
                    return _endFrom(child, Math.Max(cs, ce), depth + 1, ref nodes, out leaf, out end);
                int nc;
                if (child.get_nCharacters(out nc) == 0 && nc > 0)
                    return _endFrom(child, nc, depth + 1, ref nodes, out leaf, out end);
            }
            catch { }
            leaf = ht; end = e;
            return true;
        }

        // The currently focused accessible LEAF (no cursor) via MSAA: the foreground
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

                Guid iid = new Guid("618736E0-3C3D-11CF-810C-00AA00389B71");
                object accObj;
                int hr = AccessibleObjectFromWindow(focusHwnd, 0xFFFFFFFC, ref iid, out accObj);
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

        private static bool _plausibleCharRect(int w, int h)
        {
            return w > 0 && h > 0 && w <= 250 && h <= 200;
        }

        private static System.Windows.Rect? _lastSolidRect(System.Windows.Rect[] rects)
        {
            if (rects == null) return null;
            for (int i = rects.Length - 1; i >= 0; i--)
                if (rects[i].Width >= 2 && rects[i].Height >= 4) return rects[i];
            return null;
        }

        [System.Runtime.ExceptionServices.HandleProcessCorruptedStateExceptions, System.Security.SecurityCritical]
        private static string _selRect(TextPattern tp)
        {
            if (tp == null) return null;
            try
            {
                var sel = tp.GetSelection();
                if (sel == null || sel.Length == 0) return null;
                if (sel[0].CompareEndpoints(TextPatternRangeEndpoint.Start, sel[0], TextPatternRangeEndpoint.End) >= 0) return null;

                string how = "endglyph";
                System.Windows.Rect? r = _endGlyphRect(sel[0]);
                // Fallback: last solid rect of the whole-range rectangles (one per visual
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
                var leading = Regex.Replace(lineText, "^([ \\t]*).*", "$1");
                o.Write(leading);
            }
            return 0;
        }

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
            if (val.Length > 3 && !Regex.IsMatch(val, "\\s")
                && Regex.IsMatch(val, "^(localhost(:\\d+)?|[\\w-]+(\\.[\\w-]+)+)(:\\d+)?([/?#]|$)", RegexOptions.IgnoreCase))
            {
                o.Write("https://" + val);
            }
            return 0;
        }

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
                if (ct == ControlType.Document && !firefoxPass) continue;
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
        private static int Tabs(string[] args, System.IO.TextWriter o)
        {
            if (args.Length < 2) return 0;
            long h;
            if (!long.TryParse(args[1], out h)) return 0;
            var root = AutomationElement.FromHandle(new IntPtr(h));
            if (root == null) return 0;
            try { var _ = root.Current.Name; } catch { }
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

        private static int Omnibox(string[] args, System.IO.TextWriter o)
        {
            if (args.Length < 2) return 0;
            long h;
            if (!long.TryParse(args[1], out h)) return 0;
            var root = AutomationElement.FromHandle(new IntPtr(h));
            if (root == null) return 0;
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
                            catch { }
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
            IntPtr ph = OpenProcess(0x1000, false, proc.Id);
            if (ph != IntPtr.Zero)
            {
                var sb = new StringBuilder(1024);
                int sz = sb.Capacity;
                if (QueryFullProcessImageName(ph, 0, sb, ref sz)) fullPath = sb.ToString();
                CloseHandle(ph);
            }

            string b64 = "";
            string src = "none";

            try { b64 = IconFromShell(name); if (!string.IsNullOrEmpty(b64)) src = "shell"; } catch (Exception ex) { Console.Error.WriteLine("shell err: " + ex.Message); }

            bool isWindowsApps = fullPath.IndexOf("\\WindowsApps\\", StringComparison.OrdinalIgnoreCase) >= 0;
            if (string.IsNullOrEmpty(b64) && isWindowsApps)
            {
                try { b64 = IconFromAppxManifest(fullPath); if (!string.IsNullOrEmpty(b64)) src = "manifest"; } catch (Exception ex) { Console.Error.WriteLine("manifest err: " + ex.Message); }
            }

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

            var logoEl = FindFirstByLocalName(doc.DocumentElement, "Logo");
            if (logoEl != null)
            {
                string storeRel = (logoEl.InnerText ?? "").Trim();
                if (!string.IsNullOrEmpty(storeRel))
                    AddAssetCandidates(candidates, Path.Combine(installLoc, storeRel));
            }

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

        private static string IconFromShell(string name)
        {
            string aumid = null;
            Process[] procs;
            try { procs = Process.GetProcessesByName(name); } catch { return ""; }
            foreach (var p in procs)
            {
                IntPtr ph = OpenProcess(0x1000, false, p.Id);
                if (ph == IntPtr.Zero) continue;
                try
                {
                    uint len = 520;
                    var sb = new StringBuilder((int)len);
                    int rc = GetApplicationUserModelId(ph, ref len, sb);
                    if (rc == 0 && sb.Length > 0) { aumid = sb.ToString(); break; }
                }
                finally { CloseHandle(ph); }
            }
            if (string.IsNullOrEmpty(aumid)) { Console.Error.WriteLine("shell: no AUMID for " + name); return ""; }
            Console.Error.WriteLine("shell: AUMID=" + aumid);

            try { CoInitializeEx(IntPtr.Zero, 0x2); } catch { }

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
                biHeight = -h,
                biPlanes = 1,
                biBitCount = 32,
                biCompression = 0,
            };
            byte[] bits = new byte[w * h * 4];
            IntPtr hdc = CreateCompatibleDC(IntPtr.Zero);
            if (hdc == IntPtr.Zero) return "";
            try { if (GetDIBits(hdc, hbmp, 0, (uint)h, bits, ref bi, 0) == 0) return ""; }
            finally { DeleteDC(hdc); }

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

        private static void AddAssetCandidates(List<string> candidates, string baseP)
        {
            string ext = Path.GetExtension(baseP);
            string stem = baseP.Substring(0, baseP.Length - ext.Length);
            var sizes = new[] { ".targetsize-256", ".targetsize-96", ".targetsize-48", ".targetsize-44", ".targetsize-32", ".targetsize-24" };
            foreach (var t in sizes) candidates.Add(stem + t + "_altform-unplated" + ext);
            foreach (var t in sizes) candidates.Add(stem + t + ext);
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
            IntPtr h = SendMessage(hw, 0x7F, new IntPtr(2), IntPtr.Zero);
            if (h == IntPtr.Zero) h = SendMessage(hw, 0x7F, IntPtr.Zero, IntPtr.Zero);
            if (h == IntPtr.Zero) h = GetClassLongPtr(hw, -34);
            if (h == IntPtr.Zero) h = GetClassLongPtr(hw, -14);
            if (h == IntPtr.Zero) return "";
            using (var ic = Icon.FromHandle(h))
            using (var bm = ic.ToBitmap())
            using (var ms = new MemoryStream())
            {
                bm.Save(ms, ImageFormat.Png);
                return Convert.ToBase64String(ms.ToArray());
            }
        }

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
            if (IsIconic(h)) return 1;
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
                    PrintWindow(h, dc, 2);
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

        private static int CaptureScreen(string[] args)
        {
            if (args.Length < 6) return 2;
            int x, y, w, h;
            if (!int.TryParse(args[1], out x) || !int.TryParse(args[2], out y)
                || !int.TryParse(args[3], out w) || !int.TryParse(args[4], out h)) return 2;
            if (w <= 0 || h <= 0) return 1;
            string outPng = args[5];
            EnsurePerMonitorDpiAware();
            using (var bmp = new Bitmap(w, h))
            {
                using (var g = Graphics.FromImage(bmp))
                    g.CopyFromScreen(x, y, 0, 0, bmp.Size);
                bmp.Save(outPng, ImageFormat.Png);
            }
            return 0;
        }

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

        private static readonly Type GsmtcType =
            Type.GetType("Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType=WindowsRuntime");
        private static MethodInfo _asTaskOf1;

        private static MethodInfo AsTaskGeneric()
        {
            if (_asTaskOf1 != null) return _asTaskOf1;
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


        private sealed class AxNode
        {
            public string Src = "uia";
            public string Name = "";
            public string ClassName = "";
            public string AutomationId = "";
            public string ControlType = "";
            public string Ia2Class;
            public string Ia2Attrs;
            public int Depth;
            public int Parent = -1;
            public bool HasRect;
            public int L, T, W, H;
        }

        private sealed class Ia2Item
        {
            public Accessibility.IAccessible Acc;
            public object ChildId;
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
            catch { return null; }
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

        private static List<AxNode> WalkIa2(IntPtr hwnd, int maxNodes, int maxDepth, int budgetMs, bool wantAttrs, int baseIndex, out bool partial)
        {
            partial = false;
            var nodes = new List<AxNode>();
            var sw = Stopwatch.StartNew();
            Accessibility.IAccessible root;
            try
            {
                Guid iid = new Guid("618736E0-3C3D-11CF-810C-00AA00389B71");
                object accObj;
                int hr = AccessibleObjectFromWindow(hwnd, 0xFFFFFFFC, ref iid, out accObj);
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

        private static string Ia2Attributes(object acc)
        {
            try
            {
                var sp = acc as IServiceProviderCom;
                if (sp == null) return null;
                Guid svc = new Guid("E89F726E-C4F4-4c19-BB19-B647D7FA8478");
                Guid iid = new Guid("E89F726E-C4F4-4c19-BB19-B647D7FA8478");
                IntPtr p;
                if (sp.QueryService(ref svc, ref iid, out p) != 0 || p == IntPtr.Zero) return null;
                object obj = Marshal.GetObjectForIUnknown(p);
                Marshal.Release(p);
                var ia2 = obj as IAccessible2Attrs;
                if (ia2 == null) return null;
                string attrs;
                if (ia2.get_attributes(out attrs) != 0) return null;
                return attrs ?? "";
            }
            catch { return null; }
        }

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

        private static int AxDump(string[] args, System.IO.TextWriter o)
        {
            if (args.Length < 2) return 0;
            int maxNodes = ClampInt(ArgInt(args, 2, 1500), 1, 20000);
            int maxDepth = ClampInt(ArgInt(args, 3, 12), 0, 64);
            IntPtr hwnd = FindTargetWindow(args[1]);
            if (hwnd == IntPtr.Zero) { try { Console.Error.WriteLine("ax-dump: no window for " + args[1]); } catch { } return 0; }
            string title = "";
            try { title = AutomationElement.FromHandle(hwnd).Current.Name ?? ""; } catch { }

            bool p1;
            var uia = WalkUia(hwnd, maxNodes, maxDepth, 6000, true, out p1);
            if (uia.Count < 20) { Thread.Sleep(700); uia = WalkUia(hwnd, maxNodes, maxDepth, 6000, true, out p1); }
            var sb = new StringBuilder(64 * 1024);
            JSnapshot(sb, "uia", hwnd, title, p1, 0, uia);
            o.Write(sb.ToString()); o.Write("\n"); o.Flush();

            bool p2;
            var ia2 = WalkIa2(hwnd, maxNodes, maxDepth, 6000, true, uia.Count, out p2);
            sb.Length = 0;
            JSnapshot(sb, "ia2", hwnd, title, p2, uia.Count, ia2);
            o.Write(sb.ToString()); o.Write("\n"); o.Flush();
            try { Console.Error.WriteLine("ax-dump uia=" + uia.Count + " ia2=" + ia2.Count + (p1 || p2 ? " (partial)" : "")); } catch { }
            return 0;
        }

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

        private static int Speakers(string[] args, System.IO.TextWriter o)
        {
            if (args.Length < 2) return 0;
            var op = ParseSpeakerOpts(args, 2);
            IntPtr hwnd = FindTargetWindow(args[1]);
            if (hwnd == IntPtr.Zero) return 0;
            WakeA11y(hwnd, 250);
            string line = SpeakerSample(hwnd, op, 0);
            if (line != null) o.Write(line);
            return 0;
        }

        private static volatile bool _watchStop;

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
                    if (refind || hwnd == IntPtr.Zero)
                    {
                        hwnd = FindTargetWindow(args[1]);
                        refind = false;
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
                catch { break; }
                long spent = sw.ElapsedMilliseconds - t0;
                long wait = interval - spent;
                if (wait < 50) wait = 50;
                for (long w = 0; w < wait && !_watchStop; w += 50) Thread.Sleep(50);
            }
            return 0;
        }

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
                Marshal.ThrowExceptionForHR(enumerator.EnumAudioEndpoints(1, 1, out devices));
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
                        if (dev.Activate(ref iid, 23, IntPtr.Zero, out mgrObj) != 0 || mgrObj == null) continue;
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
                            if (ctl.GetState(out state) != 0 || state != 1) continue;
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
            IntPtr ph = OpenProcess(0x1000, false, pid);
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
            IntPtr snap = CreateToolhelp32Snapshot(0x2, 0);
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
                catch { break; }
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
            [PreserveSig] int GetAudioSessionControl(IntPtr sessionGuid, int flags, out IntPtr control);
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

        [StructLayout(LayoutKind.Sequential)]
        private struct RECT { public int L, T, R, B; }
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
        [DllImport("oleacc.dll")]
        private static extern int AccessibleChildren(Accessibility.IAccessible paccContainer, int iChildStart, int cChildren, [Out] object[] rgvarChildren, out int pcObtained);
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

        [DllImport("user32.dll")]
        private static extern IntPtr GetWindowDpiAwarenessContext(IntPtr hwnd);
        [DllImport("user32.dll")]
        private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr dpiContext);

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

    [ComImport, Guid("6D5140C1-7436-11CE-8034-00AA006009FA"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IServiceProviderCom
    {
        [PreserveSig] int QueryService(ref Guid guidService, ref Guid riid, out IntPtr ppvObject);
    }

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
    [ComImport, Guid("E89F726E-C4F4-4C19-BB19-B647D7FA8478"), InterfaceType(ComInterfaceType.InterfaceIsDual)]
    internal interface IAccessible2Attrs
    {
        void _accParent(); void _accChildCount(); void _accChild(); void _accName();
        void _accValue(); void _accDescription(); void _accRole(); void _accState();
        void _accHelp(); void _accHelpTopic(); void _accKeyboardShortcut(); void _accFocus();
        void _accSelection(); void _accDefaultAction(); void _accSelect(); void _accLocation();
        void _accNavigate(); void _accHitTest(); void _accDoDefaultAction(); void _put_accName();
        void _put_accValue();
        void _nRelations(); void _relation(); void _relations(); void _role();
        void _scrollTo(); void _scrollToPoint(); void _groupPosition(); void _states();
        void _extendedRole(); void _localizedExtendedRole(); void _nExtendedStates();
        void _extendedStates(); void _localizedExtendedStates(); void _uniqueID();
        void _windowHandle(); void _indexInParent(); void _locale();
        [PreserveSig] int get_attributes([MarshalAs(UnmanagedType.BStr)] out string attributes);
    }
}
