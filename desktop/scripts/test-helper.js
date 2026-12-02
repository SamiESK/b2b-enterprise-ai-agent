'use strict';


const uia = require('../lib/uiaHelper');

async function main() {
  console.log('platform:', process.platform);
  console.log('helper exe:', JSON.stringify(uia.exePath()));
  console.log('available:', uia.available());
  if (!uia.available()) {
    console.log('Not available — run `npm run build:uia` on Windows first.');
    process.exit(1);
  }

  console.log('\nSwitch to an app and SELECT some text. Reading in 5s...');
  for (let i = 5; i > 0; i--) { process.stdout.write(`  ${i}... `); await new Promise(r => setTimeout(r, 1000)); }
  console.log('\n');

  const sel = await uia.run('selected-text', ['4000'], { timeout: 2000 });
  console.log('selected-text =>', JSON.stringify(sel));
  const editable = await uia.run('editable', []);
  console.log('editable      =>', JSON.stringify(editable));
  const field = await uia.run('field-value', [], { timeout: 2000 });
  console.log('field-value   =>', JSON.stringify((field || '').slice(0, 120)));

  console.log('\n(No powershell.exe was spawned. If selected-text shows your highlighted text, the helper works.)');
}

main().catch(e => { console.error('FATAL', e); process.exit(1); });
