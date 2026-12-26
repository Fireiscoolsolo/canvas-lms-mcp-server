// What a student reads must be what the teacher wrote: symbols, powers, code and question numbers included.
import test from 'node:test';
import assert from 'node:assert/strict';
import { html2text } from '../../core/text.js';

test('text between < and > survives in bold, tables, code and links', () => {
  assert.equal(html2text('<strong>Assume x &lt; 5 and y &gt; 3</strong>'), '**Assume x < 5 and y > 3**');
  assert.match(html2text('<table><tr><td>Rule</td></tr><tr><td>score &lt; 60 or score &gt; 100</td></tr></table>'), /\| score < 60 or score > 100 \|/);
  assert.equal(html2text('<p>Start with <code>#include &lt;stdio.h&gt;</code></p>'), 'Start with `#include <stdio.h>`');
  assert.equal(html2text('<pre>if (a &lt; b &amp;&amp; c &gt; d) {</pre>'), '```\nif (a < b && c > d) {\n```');
  assert.equal(html2text('<a href="/x?a=1&amp;b=2">n &lt; 3 &gt; 1</a>'), '[n < 3 > 1](/x?a=1&b=2)');
  assert.equal(html2text('<h2>Use &lt;main&gt;</h2>'), '## Use <main>');
  assert.equal(html2text('<img src="a.png" alt="graph of x &lt; 5">'), '[image: graph of x < 5]');
});

test('an escaped entity is decoded once, not twice', () => {
  assert.equal(html2text('<b>Write &amp;lt; for a less-than sign</b>'), '**Write &lt; for a less-than sign**');
});

test('powers, indexes and struck-out text stay visible', () => {
  assert.equal(html2text('<p>10<sup>3</sup> m, x<sub>1</sub>, e<sup>n+1</sup></p>'), '10^3 m, x_1, e^(n+1)');
  assert.equal(html2text('<p>the 1<sup>st</sup> and 22<sup>nd</sup></p>'), 'the 1st and 22nd');
  assert.equal(html2text('<strong>10<sup>-3</sup></strong>'), '**10^-3**');
  assert.equal(html2text('<p>Due <s>Friday</s> <del>May 3</del> <strong>Monday</strong></p>'), 'Due ~~Friday~~ ~~May 3~~ **Monday**');
  assert.equal(html2text('<p>Due <span style="text-decoration: line-through;">Friday</span> Monday</p>'), 'Due ~~Friday~~ Monday');
});

test('code blocks keep their indentation', () => {
  assert.equal(html2text('<p>Fix this:</p><pre><code>def f(x):\n    if x:\n        return 1\n</code></pre><p>Then run it.</p>'),
    'Fix this:\n\n```\ndef f(x):\n    if x:\n        return 1\n```\n\nThen run it.');
});

test('question numbers match the page: start, value and lists inside lists', () => {
  assert.equal(html2text('<ol start="4"><li>Four</li><li>Five</li><li value="9">Nine</li><li>Ten</li></ol>'), '4. Four\n5. Five\n9. Nine\n10. Ten');
  assert.equal(html2text('<ol><li>One<ol><li>first</li><li>second</li></ol></li><li>Two<ul><li>note</li></ul></li><li>Three</li></ol>').replace(/\n+/g, '\n'),
    '1. One\n   1. first\n   2. second\n2. Two\n   - note\n3. Three');
  assert.equal(html2text('<ol type="a"><li>Alpha</li><li>Beta</li></ol>'), 'a. Alpha\nb. Beta');
  assert.equal(html2text('<ol style="list-style-type: upper-alpha;"><li>Alpha</li><li>Beta</li></ol>'), 'A. Alpha\nB. Beta');
});

test('videos, definition lists and named letters are not lost', () => {
  assert.equal(html2text('<video title="Lab intro" src="/media/5"></video>'), '[video: Lab intro, /media/5]');
  assert.equal(html2text('<iframe src="https://video.example/1" title="Lecture"></iframe>'), '[embedded content: Lecture, https://video.example/1]');
  assert.equal(html2text('<dl><dt>Mass</dt><dd>kg</dd><dt>Force</dt><dd>N</dd></dl>').replace(/\n+/g, '\n'), 'Mass\n   kg\nForce\n   N');
  assert.equal(html2text('<p>&alpha; = &pi;r<sup>2</sup>, ma&ntilde;ana, &Delta;t &ne; &delta;t, &Eacute;cole</p>'), 'α = πr^2, mañana, Δt ≠ δt, École');
});
