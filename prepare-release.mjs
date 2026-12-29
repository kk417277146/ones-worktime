import fs from 'node:fs';
import {execFileSync} from 'node:child_process';
import assert from 'node:assert/strict';
const file = 'ones-worktime.user.js';
execFileSync(process.execPath, ['--check',file]);
const script = fs.readFileSync(file,'utf8');
const header = script.match(/^\/\/ ==UserScript==[\s\S]*?^\/\/ ==\/UserScript==$/m)?.[0];
assert(header,'缺少脚本头');
for (const [key,ext] of [['updateURL','meta'],['downloadURL','user']]) {
  const url = header.split('\n').find(line=>line.startsWith('// @'+key+' '))?.trim().split(/\s+/).pop();
  assert.equal(url,'https://raw.githubusercontent.com/kk417277146/ones-worktime/main/ones-worktime.'+ext+'.js');
}
const version = header.match(/^\/\/ @version\s+(\d+\.\d+\.\d+)$/m)?.[1];
assert(version,'请使用三段式版本号');
fs.writeFileSync('ones-worktime.meta.js',header+'\n');
console.log('已校验版本 '+version);
