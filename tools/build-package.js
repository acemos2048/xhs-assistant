/**
 * tools/build-package.js —— 把扩展打包成可分发的 zip
 *
 * 用法：
 *   node tools/build-package.js
 *   → 产出 dist/小红书私人助理-v<版本>.zip
 *
 * 使用者拿到 zip 后：解压 → chrome://extensions → 开发者模式 → 加载已解压的扩展程序
 */
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'src', 'extension');
const DIST = path.join(ROOT, 'dist');

if (!fs.existsSync(path.join(SRC, 'manifest.json'))) {
  console.error('找不到 src/extension/manifest.json');
  process.exit(1);
}

const manifest = JSON.parse(fs.readFileSync(path.join(SRC, 'manifest.json'), 'utf8'));
const outName = `小红书私人助理-v${manifest.version}.zip`;
const outPath = path.join(DIST, outName);

fs.mkdirSync(DIST, { recursive: true });
if (fs.existsSync(outPath)) fs.unlinkSync(outPath);

// 用系统 zip，排除隐藏文件与系统垃圾
execSync(
  `zip -r -X ${JSON.stringify(outPath)} . ` +
    `-x "*.DS_Store" -x "*/.*" -x ".*"`,
  { cwd: SRC, stdio: 'inherit' }
);

const size = (fs.statSync(outPath).size / 1024 / 1024).toFixed(2);

console.log('');
console.log('打包完成：' + outPath);
console.log('体积：' + size + ' MB');
console.log('版本：' + manifest.version);
console.log('');
console.log('安装步骤：');
console.log('1. 解压这个 zip，得到一个文件夹');
console.log('2. 浏览器地址栏输入 chrome://extensions 回车');
console.log('3. 打开右上角「开发者模式」');
console.log('4. 点「加载已解压的扩展程序」，选中刚才解压的文件夹');
console.log('5. 打开并登录 www.xiaohongshu.com，刷新一次页面');
console.log('6. 点浏览器工具栏的「小红书私人助理」图标，右侧出现面板');
console.log('');
console.log('注意：只支持电脑版 Chrome / Edge，手机上不能用。');
