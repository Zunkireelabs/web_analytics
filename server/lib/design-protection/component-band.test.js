import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderComponent } from './component-render.js';

const rec = { wrapper: '<section class="cta"><h2>{{HEADING}}</h2><p>{{TEXT}}</p><a href="{{LINK_URL}}">{{LINK_TEXT}}</a></section>', band: { tag: 'section', cls: 'band dark', bg: 'rgb(11, 79, 74)', image: null, color: 'rgb(255, 255, 255)', padTop: 40, padBottom: 40, mids: [{ tag: 'div', cls: 'wrap' }] } };
const content = { heading: 'H', text: 'T', linkText: 'L', linkUrl: '/x' };

test('a native component carries its own coloured band (and the ancestors\' classes) when generated', () => {
  const { html } = renderComponent('cta', rec, content);
  assert.match(html, /^<section class="band dark" style="background-color:rgb\(11, 79, 74\);color:rgb\(255, 255, 255\);padding-top:40px;padding-bottom:40px"><div class="wrap"><section class="cta">/);
  assert.match(html, /<\/section><\/div><\/section>$/);
});
test('verification (probe) compares the bare component, and a component with no band is unchanged', () => {
  assert.match(renderComponent('cta', rec, content, { probe: true }).html, /^<section class="cta"/);
  assert.match(renderComponent('cta', { ...rec, band: null }, content).html, /^<section class="cta"/);
});

import { hostFallbackSelector } from './component-reference.js';
test('the fallback locator is the component\'s own id or first classes, never a positional path', () => {
  assert.equal(hostFallbackSelector('<section class="bottom-cta" id="demo"><h2>x</h2></section>'), 'section#demo');
  assert.equal(hostFallbackSelector('<div class="a b c d"><p>x</p></div>'), 'div.a.b.c');
  assert.equal(hostFallbackSelector('<div><p>x</p></div>'), null);
});
