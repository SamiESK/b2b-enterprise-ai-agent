import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const src = readFileSync(path.join(D, 'src/strip/conv-renderer.js'), 'utf8');
const fn = (start, end) => src.slice(src.indexOf(start), src.indexOf(end, src.indexOf(start)));

describe('a new answer is read from its start', () => {
  it('every new exchange starts NOT following', () => {
    expect(fn('function _pinToTop(exchange) {', '\n}\n')).toMatch(/_following = false;/);
    expect(src).toMatch(/^let _following\s+= false;/m);
  });

  it('not following, the view stays where the question was pinned', () => {
    expect(fn('function _measureFollowTarget() {', '\n}\n')).toMatch(/if \(!_following\) return _pinnedTop;/);
  });

  it('when it finishes, it settles at the end only for a user who followed it', () => {
    const fin = fn('function _finishFinalize() {', '\nexport function clearConvThread(');
    expect(fin).toMatch(/const _wasFollowing = _following;\s*_following = false;\s*_trimSpacer\(\);/);
    expect(fin).toMatch(/if \(_wasFollowing && !_userScrolledUp\) \{\s*_scrollTo\(_contentMaxScrollTop\(\)\);/);
    expect(fin).not.toMatch(/_scrollTo\(convThread\.scrollHeight - convThread\.clientHeight\)/);
  });
});

describe('following is the user’s choice', () => {
  it('the ↓ button mid-answer follows it to the end', () => {
    expect(fn('function _jumpToBottom() {', '\n}\n')).toMatch(/if \(_isGenerating\(\) && _pinnedTop >= 0\) \{ _following = true; _startFollowLoop\(\);/);
  });

  it('scrolling down past the question to the end follows; scrolling up stops', () => {
    const onScroll = fn("convThread.addEventListener('scroll', () => {", '}, { passive: true });');
    expect(onScroll).toMatch(/_following = !_userScrolledUp && st > _pinnedTop \+ 4;/);
    expect(fn('function _wantsToFollow() {', '\n}\n')).toMatch(/return _pinnedTop >= 0 && convThread\.scrollTop > _pinnedTop \+ 4 && _atBottom\(\);/);
  });

  it('a stopped or failed answer forgets it', () => {
    expect(fn('export function abortStreaming() {', '\n}\n')).toMatch(/_following = false;/);
  });
});
