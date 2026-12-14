import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');
const Parser = require(path.join(projectRoot, 'src', 'md-parser.js'));
const SensitiveCheck = require(path.join(projectRoot, 'src', 'sensitive-check.js'));

// 1. manifest.json 最小权限、资源完整性与 JS 语法检查
const manifestPath = path.join(projectRoot, 'manifest.json');
const manifestRaw = fs.readFileSync(manifestPath);
assert.ok(!(manifestRaw[0] === 0xef && manifestRaw[1] === 0xbb && manifestRaw[2] === 0xbf), 'manifest.json 不应带 BOM');
const manifest = JSON.parse(manifestRaw.toString('utf8'));
assert.equal(manifest.manifest_version, 3);
assert.deepEqual(manifest.permissions, ['storage'], '权限应最小化为仅 storage');

const referencedFiles = new Set([
  ...Object.values(manifest.icons || {}),
  ...manifest.content_scripts.flatMap((cs) => [...(cs.js || []), ...(cs.css || [])]),
]);
for (const rel of referencedFiles) {
  const full = path.join(projectRoot, rel);
  assert.ok(fs.existsSync(full), `manifest 引用文件缺失: ${rel}`);
  if (rel.endsWith('.js')) {
    const buf = fs.readFileSync(full);
    assert.ok(!(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf), `${rel} 不应带 UTF-8 BOM`);
    execFileSync(process.execPath, ['--check', full], { stdio: 'pipe' });
  }
}
console.log('✓ 1. manifest.json 最小权限、文件完整性与 JS 语法检查通过');

// 2. 示例 Markdown 解析、前缀补全、排雷检测与图片匹配测试
const sampleMd = fs.readFileSync(path.join(projectRoot, 'examples', 'sample-post.md'), 'utf8');
const parsed = Parser.parseMarkdown(sampleMd);
assert.equal(parsed.title, '【レオ泉】示例篇名：雨后石阶');
assert.equal(parsed.hasDisclaimer, true);
assert.equal(parsed.images.length, 1);
assert.equal(parsed.images[0].basename, '01_river.jpg');
assert.ok(parsed.images[0].caption.includes('示例图注'));

assert.equal(Parser.ensureLeosenaTitlePrefix('雨后石阶'), '【レオ泉】雨后石阶');
assert.equal(Parser.ensureLeosenaTitlePrefix('【レオ泉】雨后石阶'), '【レオ泉】雨后石阶');

const matchRes = Parser.matchLocalImages(parsed.images, [
  { name: '01_river.jpg', webkitRelativePath: 'old/images/01_river.jpg', marker: 'old' },
  { name: '01_river.jpg', webkitRelativePath: 'new/images/01_river.jpg', marker: 'new' },
]);
assert.equal(matchRes.matched.size, 1);
assert.equal(matchRes.matched.get(0).marker, 'new', '同名图应优先匹配最新导入项，防止跨篇串图');

const htmlText = Parser.renderLofterHtml(parsed, {
  mode: 'text',
  includeImages: true,
  includeCaptions: true,
  boldHeadings: true,
  prependDisclaimer: true,
  disclaimerText: '测试排雷不应重复插入',
  uploadedMap: {
    0: { url: 'https://imglf4.lf127.net/img/demo.jpg', width: 1200, height: 800 },
  },
});
assert.ok(htmlText.includes('thumbnail=1080x0'), '文字模式应生成官方 1080 缩略参数');
assert.ok(htmlText.includes('smallsrc='), '文字模式应包含 smallsrc');
assert.ok(htmlText.includes('<strong>一 序幕</strong>'), '小标题应加粗');
assert.ok(!htmlText.includes('测试排雷不应重复插入'), '正文已有排雷时不应重复插入');
assert.ok(!htmlText.includes('!['), '不应残留 Markdown 图片语法');

// 3. 边界回归测试：括号路径、带 title 图片、多一级/五级标题、加粗嵌套斜体、emoji 截断、安全转义与全量自检
const edgeMd = [
  '# 第一篇',
  '',
  '这是 **加粗中的 *嵌套斜体* 文案** 与 <script>alert(1)</script>。',
  '',
  '# 第二章小标题',
  '',
  '##### 五级小标题',
  '',
  '![截图](images/01 (1).jpg)',
  '*括号路径图注含风险词：自杀测试*',
  '',
  '![带标题图](images/02.jpg "这是标题")',
  '',
  '*图片空一行后的普通斜体独白*',
].join('\n');

const edgeParsed = Parser.parseMarkdown(edgeMd);
assert.equal(edgeParsed.title, '第一篇');
assert.equal(edgeParsed.images.length, 2, '应识别带括号路径和带 title 的两张图');
assert.equal(edgeParsed.images[0].basename, '01 (1).jpg');
assert.equal(edgeParsed.images[1].basename, '02.jpg');
assert.equal(edgeParsed.images[1].caption, '', '图片后空一行的斜体不应被误吞为图注');

const edgeHtml = Parser.renderLofterHtml(edgeParsed, {
  mode: 'text',
  includeImages: true,
  includeCaptions: true,
  prependDisclaimer: true,
  disclaimerText: 'CP向非乙女向 狮心组 499 OOC致歉',
  uploadedMap: {
    0: { url: 'https://imglf4.lf127.net/img/a.jpg' },
    1: { url: 'javascript:alert(1)' },
  },
});
assert.ok(edgeHtml.includes('CP向非乙女向 狮心组 499 OOC致歉'), '无排雷且勾选时应自动补全');
assert.ok(edgeHtml.includes('<strong>加粗中的 <em>嵌套斜体</em> 文案</strong>'), '加粗嵌套斜体应正确闭合');
assert.ok(edgeHtml.includes('<strong>第二章小标题</strong>'), '正文后续一级标题应转为小标题块');
assert.ok(edgeHtml.includes('<strong>五级小标题</strong>'), '五级标题应转为小标题块');
assert.ok(!edgeHtml.includes('<script>'), '必须转义 HTML 脚本标签');
assert.ok(!edgeHtml.includes('javascript:'), '必须拦截非 HTTP/HTTPS 图片 URL');

// Unicode 码点截断测试（含 emoji 不应产生孤立代理字符）
const emojiCut = Parser.truncateCodePoints('🦁'.repeat(60), 50);
assert.equal(Array.from(emojiCut).length, 50);
assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(emojiCut), '截断不得拆分 emoji 代理对');

// 敏感词自检覆盖标题 + 正文 + 图注
const docRisk = SensitiveCheck.scanDocument(
  { title: '测试高潮标题', blocks: edgeParsed.blocks },
  ['自定义违禁词']
);
assert.ok(docRisk.findings.some((f) => f.location === '标题' && f.word === '高潮'), '应检出标题中的风险词');
assert.ok(docRisk.findings.some((f) => f.location === '图注' && f.word === '自杀'), '应检出图注中的风险词');
console.log('✓ 2. 解析、括号/title 图片、嵌套语法、emoji 截断、安全防护与标题/图注自检全部通过');

// 4. 仓库级脱敏硬扫查（禁止任何本机绝对路径、邮箱、手机号、内网 IP 与密钥泄漏）
const walkFiles = (dir) => {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === '.git' || ent.name === 'node_modules') continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkFiles(full));
    else if (/\.(js|mjs|json|css|md|txt)$/i.test(ent.name) || ent.name === 'LICENSE' || ent.name === '.gitignore') {
      out.push(full);
    }
  }
  return out;
};

const forbiddenPatterns = [
  { name: 'Windows盘符绝对路径', re: /[A-Za-z]:\\[^\s"'`]+/i },
  { name: '类Unix用户主目录绝对路径', re: /\/(?:Users|home)\/[A-Za-z0-9._-]+\//i },
  { name: '疑似API密钥或Token', re: /(?:gho_|ghp_|ghs_|github_pat_|sk-|AIza)[A-Za-z0-9_-]{12,}/ },
  { name: '个人邮箱', re: /[A-Za-z0-9._%+-]+@(?:gmail|qq|163|126|outlook|hotmail|icloud)\.com/i },
  { name: '个人手机号', re: /(?<!\d)1[3-9]\d{9}(?!\d)/ },
  { name: '内网IP地址', re: /(?<!\d)(?:192\.168|10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}(?!\d)/ },
];

const leaks = [];
for (const file of walkFiles(projectRoot)) {
  if (path.resolve(file) === path.resolve(__filename)) continue;
  const content = fs.readFileSync(file, 'utf8');
  for (const rule of forbiddenPatterns) {
    const m = content.match(rule.re);
    if (m) {
      leaks.push(`${path.relative(projectRoot, file)} -> ${rule.name}: ${m[0]}`);
    }
  }
}
assert.equal(leaks.length, 0, `发现脱敏泄漏项:\n${leaks.join('\n')}`);
console.log('✓ 3. 全仓库泛化脱敏硬扫查通过（0 敏感路径/账号/邮箱/密钥泄漏）');
console.log('\nALL_TESTS_PASSED');
