import screenshot from 'screenshot-desktop';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function takeOne() {
  const dir = path.join(__dirname, 'shots');
  fs.mkdirSync(dir, { recursive: true });

  const file = path.join(dir, `test_${Date.now()}.png`);
  const img = await screenshot({ format: 'png' });
  fs.writeFileSync(file, img);

  console.log('Saved:', file);
  console.log('Size:', img.length, 'bytes');
}

takeOne().catch(err => console.error('FAILED:', err.message));