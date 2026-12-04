import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { detectLang, formatPauseNotice } from '../core/i18n.mjs';
import {
  buildCompactMessage,
  buildFallbackMessage,
  toSingleLine,
} from '../core/message-builder.mjs';

describe('message-builder & i18n', () => {
  it('single-lines multi-line inputs with ⏎ without leaving newlines', () => {
    const out = toSingleLine('第一行  \r\n\n  第二行\t\t内容\n第三行');
    assert.equal(out, '第一行 ⏎ 第二行 内容 ⏎ 第三行');
    assert.equal(out.includes('\n'), false);
    assert.equal(out.includes('\r'), false);
  });

  it('builds pre_turn / mid_task / idle_edge compact payloads and truncates >3000 chars', () => {
    const preZh = buildCompactMessage({
      kind: 'pre_turn',
      lastUserInput: '重构\n队列模块',
      lang: 'auto',
    });
    assert.equal(preZh.lang, 'zh');
    assert.equal(preZh.slashCmd, '/compact');
    assert.ok(preZh.tailText.includes('重构 ⏎ 队列模块'));
    assert.equal(preZh.fullText.includes('\n'), false);

    const preLong = buildCompactMessage({
      kind: 'pre_turn',
      lastUserInput: 'x'.repeat(3500),
      lang: 'en',
    });
    assert.equal(preLong.lang, 'en');
    assert.ok(preLong.tailText.includes('included in the summary'));
    assert.ok(preLong.tailText.length < 200);

    const mid = buildCompactMessage({
      kind: 'mid_task',
      lastUserInput: 'Migrate all modules to ESM',
      lang: 'auto',
    });
    assert.equal(mid.lang, 'en');
    assert.ok(mid.tailText.includes('Migrate all modules to ESM'));

    const idle = buildCompactMessage({ kind: 'idle_edge', lastUserInput: 'ignored' });
    assert.equal(idle.slashCmd, '/compact');
    assert.equal(idle.tailText, '');
    assert.equal(idle.fullText, '/compact');
  });

  it('builds fallback resume messages and pause notices', () => {
    assert.equal(detectLang('auto', '请帮我重构'), 'zh');
    assert.equal(detectLang('auto', 'Refactor queue'), 'en');

    const fb = buildFallbackMessage({ kind: 'pre_turn', lastUserInput: '运行测试\n并提交' });
    assert.ok(fb.includes('运行测试 ⏎ 并提交'));

    const notice = formatPauseNotice('zh', { trigger: 'pre_turn', n: 150000, hostThreshold: 258585 });
    assert.ok(notice.includes('150k/259k'));
  });

  it('carries uploaded media attachment paths into pre_turn, mid_task, and fallback messages on a single line', () => {
    const preWithMedia = buildCompactMessage({
      kind: 'pre_turn',
      lastUserInput: '请帮我修复图表遮挡问题',
      mediaPaths: ['C:/tmp/chart_a.jpg', 'C:/tmp/chart_b.png'],
      lang: 'auto',
    });
    assert.equal(preWithMedia.lang, 'zh');
    assert.equal(preWithMedia.fullText.includes('\n'), false);
    assert.ok(preWithMedia.tailText.includes('read_file'));
    assert.ok(preWithMedia.tailText.includes('C:/tmp/chart_a.jpg, C:/tmp/chart_b.png'));

    // Image-only message (empty text) still preserves media paths
    const imageOnly = buildCompactMessage({
      kind: 'pre_turn',
      lastUserInput: '',
      mediaPaths: ['C:/tmp/only.png'],
      lang: 'zh',
    });
    assert.ok(imageOnly.tailText.includes('read_file'));
    assert.ok(imageOnly.tailText.includes('C:/tmp/only.png'));

    const fb = buildFallbackMessage({
      kind: 'pre_turn',
      lastUserInput: 'Fix chart overlap',
      mediaPaths: ['C:/tmp/chart_a.jpg'],
      lang: 'auto',
    });
    assert.ok(fb.includes('read_file'));
    assert.ok(fb.includes('C:/tmp/chart_a.jpg'));
  });
});
