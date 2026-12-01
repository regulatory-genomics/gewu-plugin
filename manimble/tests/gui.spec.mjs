import {cp, readFile, writeFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {join} from 'node:path';

export function register({test, expect, startFixture}) {
  test('pastes an image into the deck, not into chat or text', async ({page}) => {
    test.setTimeout(240000);
    const fixture = await startFixture({settings:{python:process.env.MANIMBLE_ENGINE_PYTHON, engineRoot:process.env.MANIMBLE_ENGINE_ROOT}});
    try {
      await cp(new URL('../fixtures/deck/', import.meta.url), join(fixture.root,'deck'), {recursive:true});
      await page.goto(fixture.url);
      await expect(page.getByRole('textbox',{name:'Message'})).toBeEnabled();
      await page.getByRole('button',{name:'Show files',exact:true}).click();
      await page.getByRole('tab',{name:'PREVIEW'}).click();
      page.once('dialog', d => d.accept('deck'));
      await page.locator('.plugin-row').filter({hasText:'Manimble'}).getByRole('button',{name:'Open…',exact:true}).click();
      const editor = page.frameLocator('iframe[title="Slide editor"]');
      await expect(editor.locator('#canvas img.frame')).toBeVisible({timeout:120000});
      await page.context().grantPermissions(['clipboard-read','clipboard-write']);
      const bytes = await page.evaluate(async () => {
        const image = document.createElement('canvas'); image.width=800; image.height=800;
        const ctx = image.getContext('2d'), pixels = ctx.createImageData(800,800);
        let seed=17431;
        for(let i=0;i<pixels.data.length;i+=4) {
          for(let c=0;c<3;c++) { seed=(Math.imul(seed,1664525)+1013904223)>>>0; pixels.data[i+c]=seed>>>24; }
          pixels.data[i+3]=255;
        }
        ctx.putImageData(pixels,0,0);
        const blob = await new Promise(resolve=>image.toBlob(resolve,'image/png'));
        await navigator.clipboard.write([new ClipboardItem({'image/png':blob})]);
        return blob.size;
      });
      await editor.locator('#canvas').evaluate(canvas => canvas.addEventListener('paste',event => {window.nativePaste=event.isTrusted;},{once:true}));
      await editor.locator('#canvas').focus();
      await page.keyboard.press('Control+V');
      await expect.poll(() => editor.locator('#canvas').evaluate(() => window.nativePaste)).toBe(true);
      expect(bytes).toBeGreaterThan(1024*1024);
      const source = () => readFile(join(fixture.root,'deck/slides.py'),'utf8');
      await expect.poll(source,{timeout:60000}).toContain('ImageMobject');
      const image = editor.locator('.hit[aria-label^="image"]');
      await expect(image).toHaveAttribute('aria-selected','true');
      await expect(editor.locator('#status')).toHaveText('Saved Intro',{timeout:60000});
      if (process.env.GEWU_UI_EVIDENCE) await page.screenshot({path:join(process.env.GEWU_UI_EVIDENCE,'image-inserted.png')});
      await editor.getByRole('button',{name:'Undo',exact:true}).click();
      await expect.poll(source,{timeout:60000}).not.toContain('ImageMobject');
      await editor.getByRole('button',{name:'Redo',exact:true}).click();
      // The canvas keeps its previous frame until the new render lands, so the
      // saved source, not a visible hit box, is what proves the redo stuck.
      await expect.poll(source,{timeout:60000}).toContain('ImageMobject');
      await expect(editor.locator('#status')).toHaveText('Saved Intro',{timeout:120000});
      await page.getByRole('button',{name:'Reload view',exact:true}).click();
      await expect(image).toBeVisible({timeout:120000});
      await editor.locator('.insert-menu > summary').click();
      const chooser = page.waitForEvent('filechooser');
      await editor.getByRole('button',{name:'Image…',exact:true}).click();
      const png = await page.evaluate(() => document.createElement('canvas').toDataURL('image/png').split(',')[1]);
      await (await chooser).setFiles({name:'again.png',mimeType:'image/png',buffer:Buffer.from(png,'base64')});
      await expect.poll(async()=>((await source()).match(/ImageMobject/g)??[]).length,{timeout:60000}).toBe(2);
      await expect(editor.locator('#status')).toHaveText('Saved Intro',{timeout:60000});
      const before = await source();
      const text = editor.locator('.hit[aria-label^="text"]');
      await text.dispatchEvent('dblclick');
      await expect(editor.locator('#inline')).toBeFocused();
      await editor.locator('#inline').evaluate(async input => {
        const c=document.createElement('canvas'); c.width=4;c.height=4;
        const blob=await new Promise(resolve=>c.toBlob(resolve,'image/png'));
        const t=new DataTransfer(); t.items.add(new File([blob],'text-paste.png',{type:'image/png'}));
        input.dispatchEvent(new ClipboardEvent('paste',{clipboardData:t,bubbles:true,cancelable:true}));
      });
      await editor.locator('#inline').press('Escape');
      await page.getByRole('textbox',{name:'Message'}).evaluate(async input => {
        const c=document.createElement('canvas');c.width=4;c.height=4;
        const blob=await new Promise(resolve=>c.toBlob(resolve,'image/png'));
        const t=new DataTransfer();t.items.add(new File([blob],'chat-paste.png',{type:'image/png'}));
        input.dispatchEvent(new ClipboardEvent('paste',{clipboardData:t,bubbles:true,cancelable:true}));
      });
      await expect(page.locator('#attachments')).toBeVisible();
      expect(await source()).toBe(before);
    } finally { await fixture.close(); }
  });
  test('a slide edited outside the editor appears without a reload', async ({page}) => {
    test.setTimeout(240000);
    const fixture = await startFixture({settings:{python:process.env.MANIMBLE_ENGINE_PYTHON, engineRoot:process.env.MANIMBLE_ENGINE_ROOT}});
    try {
      await cp(new URL('../fixtures/deck/', import.meta.url), join(fixture.root, 'deck'), {recursive:true});
      await page.goto(fixture.url);
      await expect(page.getByRole('textbox',{name:'Message'})).toBeEnabled();
      await page.getByRole('button',{name:'Show files',exact:true}).click();
      await page.getByRole('tab',{name:'PREVIEW'}).click();
      page.once('dialog', dialog => dialog.accept('deck'));
      await page.locator('.plugin-row').filter({hasText:'Manimble'}).getByRole('button', {name:'Open…', exact:true}).click();
      const editor = page.frameLocator('iframe[title="Slide editor"]');
      const label = editor.locator('.hit[aria-label^="text"]');
      await expect(label).toHaveAttribute('aria-label', /GeWu slide fixture/, {timeout:120000});
      // An agent, or the reader in an editor next door, writes the slide file.
      const file = join(fixture.root, 'deck/slides.py');
      await writeFile(file, (await readFile(file,'utf8')).replace('GeWu slide fixture','Changed from outside'));
      // No Reload view: the plugin watches the deck and pushes the change.
      await expect(label).toHaveAttribute('aria-label', /Changed from outside/, {timeout:120000});
    } finally { await fixture.close(); }
  });
  test('copy, paste and duplicate objects, and insert text where the pointer is', async ({page}) => {
    test.setTimeout(240000);
    const fixture = await startFixture({settings:{python:process.env.MANIMBLE_ENGINE_PYTHON, engineRoot:process.env.MANIMBLE_ENGINE_ROOT}});
    try {
      await cp(new URL('../fixtures/deck/', import.meta.url), join(fixture.root, 'deck'), {recursive:true});
      await page.goto(fixture.url);
      await expect(page.getByRole('textbox',{name:'Message'})).toBeEnabled();
      await page.getByRole('button',{name:'Show files',exact:true}).click();
      await page.getByRole('tab',{name:'PREVIEW'}).click();
      page.once('dialog', dialog => dialog.accept('deck'));
      await page.locator('.plugin-row').filter({hasText:'Manimble'}).getByRole('button', {name:'Open…', exact:true}).click();
      const editor = page.frameLocator('iframe[title="Slide editor"]');
      const hits = editor.locator('.hit');
      const canvas = editor.locator('#canvas');
      await expect(hits).toHaveCount(2, {timeout:120000});

      // Copy then paste the text: a second text appears and the new one is selected.
      await editor.locator('.hit[aria-label^="text"]').click();
      await canvas.press('Control+c');
      await expect(editor.locator('#status')).toHaveText('Copied 1', {timeout:60000});
      await canvas.press('Control+v');
      await expect(hits).toHaveCount(3, {timeout:120000});
      // Duplicate keeps the same rule: objects when something is selected.
      await canvas.press('Control+d');
      await expect(hits).toHaveCount(4, {timeout:120000});
      // The deck really gained the code, not just the canvas.
      await expect.poll(() => readFile(join(fixture.root,'deck/slides.py'),'utf8'), {timeout:60000})
        .toMatch(/[\s\S]*Text\("GeWu slide fixture"\)[\s\S]*Text\("GeWu slide fixture"\)/);

      // Insert > Text arms placement; the next click decides where it lands.
      await editor.locator('.insert-menu').click();
      await editor.getByRole('button',{name:'Text',exact:true}).click();
      await expect(editor.locator('#status')).toContainText('Click on the slide');
      const box = await canvas.boundingBox();
      const at = {x: Math.round(box.width * 0.3), y: Math.round(box.height * 0.7)};
      await canvas.click({position: at});
      await expect(hits).toHaveCount(5, {timeout:120000});
      const fresh = editor.locator('.hit[aria-label="text Text"]');
      const placed = await fresh.boundingBox();
      // The text is centred on the click, not on the slide.
      expect(Math.abs(placed.x + placed.width / 2 - (box.x + at.x))).toBeLessThan(8);
      expect(Math.abs(placed.y + placed.height / 2 - (box.y + at.y))).toBeLessThan(8);

      // A text that still says "Text" opens with that word selected, so typing replaces it.
      await fresh.dblclick();
      const inline = editor.locator('#inline');
      await expect(inline).toHaveValue('Text', {timeout:30000});
      expect(await inline.evaluate((area) => [area.selectionStart, area.selectionEnd])).toEqual([0, 4]);
      await page.keyboard.type('Written over the placeholder');
      await inline.press('Control+Enter');
      await expect.poll(() => readFile(join(fixture.root,'deck/slides.py'),'utf8'), {timeout:60000})
        .toContain('Written over the placeholder');
      await expect(editor.locator('.hit[aria-label="text Written over the placeholder"]')).toHaveCount(1, {timeout:60000});
      expect(await readFile(join(fixture.root,'deck/slides.py'),'utf8')).not.toContain('Text("Text"');
    } finally { await fixture.close(); }
  });
  test('speaker notes are shown and stay editable in the preview', async ({page}) => {
    test.setTimeout(240000);
    const fixture = await startFixture({settings:{python:process.env.MANIMBLE_ENGINE_PYTHON, engineRoot:process.env.MANIMBLE_ENGINE_ROOT}});
    try {
      await cp(new URL('../fixtures/deck/', import.meta.url), join(fixture.root, 'deck'), {recursive:true});
      const deck = join(fixture.root, 'deck/slides.py');
      // a deck that already carries notes: the panel must show them, not an empty box
      await writeFile(deck, (await readFile(deck,'utf8')).replace('def construct(self):',
        'def construct(self):\n        self.next_slide(notes="Existing note")  # manimble notes'));
      await page.goto(fixture.url);
      await expect(page.getByRole('textbox',{name:'Message'})).toBeEnabled();
      await page.getByRole('button',{name:'Show files',exact:true}).click();
      await page.getByRole('tab',{name:'PREVIEW'}).click();
      page.once('dialog', dialog => dialog.accept('deck'));
      await page.locator('.plugin-row').filter({hasText:'Manimble'}).getByRole('button', {name:'Open…', exact:true}).click();
      const editor = page.frameLocator('iframe[title="Slide editor"]');
      const notes = editor.locator('#notes');
      await expect(notes).toHaveValue('Existing note', {timeout:120000});

      await notes.fill('Written from the preview');
      await notes.press('Control+Enter');
      await expect.poll(() => readFile(deck,'utf8'), {timeout:60000}).toContain('Written from the preview');
      await expect(notes).toHaveValue('Written from the preview', {timeout:120000});

      // notes are a normal deck edit: undo takes them back
      await editor.getByRole('button',{name:'Undo',exact:true}).click();
      await expect.poll(() => readFile(deck,'utf8'), {timeout:60000}).not.toContain('Written from the preview');
      await expect(notes).toHaveValue('Existing note', {timeout:120000});
    } finally { await fixture.close(); }
  });
  test('floating assistant preserves slide selection, image editing and export', async ({page}) => {
    test.setTimeout(300000);
    const fixture = await startFixture({settings:{python:process.env.MANIMBLE_ENGINE_PYTHON,engineRoot:process.env.MANIMBLE_ENGINE_ROOT}});
    try {
      await page.setViewportSize({width:1440,height:900});
      await cp(new URL('../fixtures/deck/',import.meta.url),join(fixture.root,'deck'),{recursive:true});
      await page.goto(fixture.url);
      await expect(page.getByRole('textbox',{name:'Message'})).toBeEnabled();
      await page.getByRole('button',{name:'Show files',exact:true}).click();
      await page.getByRole('tab',{name:'PREVIEW'}).click();
      page.once('dialog',dialog=>dialog.accept('deck'));
      await page.locator('.plugin-row').filter({hasText:'Manimble'}).getByRole('button',{name:'Open…',exact:true}).click();
      const editor = page.frameLocator('iframe[title="Slide editor"]');
      await expect(editor.locator('#canvas img.frame')).toBeVisible({timeout:120000});
      await editor.locator('body').evaluate(body=>{body.dataset.live='same-document';});
      const screenshot = async name => { if(process.env.GEWU_UI_EVIDENCE) await page.screenshot({path:join(process.env.GEWU_UI_EVIDENCE,name+'.png')}); };
      await screenshot('assistant-normal');
      await page.getByRole('button',{name:'Expand editor',exact:true}).click();
      await screenshot('assistant-collapsed');
      await page.context().grantPermissions(['clipboard-read','clipboard-write']);
      await page.evaluate(async()=>{
        const canvas=document.createElement('canvas');canvas.width=80;canvas.height=40;
        const c=canvas.getContext('2d');c.fillStyle='#f04d5a';c.fillRect(0,0,80,40);c.fillStyle='#ffffff';c.fillRect(8,8,24,24);
        const blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/png'));
        await navigator.clipboard.write([new ClipboardItem({'image/png':blob})]);
      });
      await editor.locator('#canvas').focus();
      await page.keyboard.press('Control+V');
      const source = ()=>readFile(join(fixture.root,'deck/slides.py'),'utf8');
      const image = editor.locator('.hit[aria-label^="image"]');
      await expect(image).toHaveAttribute('aria-selected','true',{timeout:60000});
      await expect(editor.locator('#status')).toHaveText('Saved Intro',{timeout:60000});
      const before = await source();
      const bounds = await editor.locator('#canvas').boundingBox();
      const launcher = page.getByRole('button',{name:'Open assistant',exact:true});
      await launcher.click();
      await screenshot('assistant-floating');
      const prompt=page.getByRole('textbox',{name:'Message'});
      await prompt.fill('Describe this slide');await prompt.press('Enter');
      await expect(page.locator('#transcript')).toContainText('No plugin tool selected.');
      await page.getByRole('button',{name:'Pin assistant',exact:true}).click();
      await screenshot('assistant-pinned');
      await expect(image).toHaveAttribute('aria-selected','true');
      await page.getByRole('button',{name:'Unpin assistant',exact:true}).click();
      await page.getByRole('button',{name:'Collapse assistant',exact:true}).click();
      await expect.poll(()=>editor.locator('#canvas').boundingBox()).toEqual(bounds);
      await expect(editor.locator('body')).toHaveAttribute('data-live','same-document');
      await expect(image).toHaveAttribute('aria-selected','true');
      await editor.locator('#canvas').press('ArrowRight');
      await expect.poll(source,{timeout:60000}).not.toBe(before);
      await expect(editor.locator('#status')).toHaveText('Saved Intro',{timeout:60000});
      const moved=await source();
      await editor.getByRole('button',{name:'Undo',exact:true}).click();
      await expect.poll(source,{timeout:60000}).toBe(before);
      await editor.getByRole('button',{name:'Redo',exact:true}).click();
      await expect.poll(source,{timeout:60000}).toBe(moved);
      await page.getByRole('button',{name:'Reload view',exact:true}).click();
      await expect(image).toBeVisible({timeout:120000});
      await launcher.click();
      await page.setViewportSize({width:390,height:844});
      await expect(page.getByRole('button',{name:'Collapse assistant',exact:true})).toBeInViewport();
      await screenshot('assistant-narrow');
      await page.getByRole('button',{name:'Collapse assistant',exact:true}).click();
      await page.setViewportSize({width:1440,height:900});
      await editor.getByRole('button',{name:'Export PPTX',exact:true}).click();
      const download=editor.locator('#download');
      await expect(download).toBeVisible({timeout:180000});
      const browserDownload = page.waitForEvent('download');
      await download.click();
      expect((await browserDownload).suggestedFilename()).toBe('deck.pptx');
      const response=await page.request.get(new URL(await download.getAttribute('href'),page.url()).href);
      expect(response.ok()).toBe(true);
      const output=join(fixture.root,'assistant-export.pptx');
      await writeFile(output,await response.body());
      execFileSync(process.env.MANIMBLE_ENGINE_PYTHON,['-c',`import sys,zipfile,io
from PIL import Image
with zipfile.ZipFile(sys.argv[1]) as z:
    media=[n for n in z.namelist() if n.startswith('ppt/media/') and n.endswith('.png')]
    assert media
    for name in media:
        Image.open(io.BytesIO(z.read(name))).verify()
    assert any(sum(count for count,color in Image.open(io.BytesIO(z.read(name))).convert('RGB').getcolors(10000000) if color==(240,77,90))>1000 for name in media)
    assert any(b'/image' in z.read(n) for n in z.namelist() if n.startswith('ppt/slides/_rels/'))
`,output],{timeout:30000});
    } finally {await fixture.close();}
  });
  test('canvas fits the visible stage and side panels never cover it', async ({page}) => {
    test.setTimeout(180000);
    const fixture = await startFixture({settings:{python:process.env.MANIMBLE_ENGINE_PYTHON, engineRoot:process.env.MANIMBLE_ENGINE_ROOT}});
    try {
      await page.setViewportSize({width:1440,height:900});
      await cp(new URL('../fixtures/deck/', import.meta.url), join(fixture.root, 'deck'), {recursive:true});
      await page.goto(fixture.url);
      await expect(page.getByRole('textbox',{name:'Message'})).toBeEnabled();
      await page.getByRole('button',{name:'Show files',exact:true}).click();
      await page.getByRole('tab',{name:'PREVIEW'}).click();
      page.once('dialog', d => d.accept('deck'));
      await page.locator('.plugin-row').filter({hasText:'Manimble'}).getByRole('button',{name:'Open…',exact:true}).click();
      const editor = page.frameLocator('iframe[title="Slide editor"]');
      await expect(editor.locator('#canvas img.frame')).toBeVisible({timeout:120000});
      await expect(editor.locator('#inspector')).toBeHidden();
      if (process.env.GEWU_UI_EVIDENCE) await page.screenshot({path:join(process.env.GEWU_UI_EVIDENCE,'normal.png')});
      await page.getByRole('button',{name:'Expand editor',exact:true}).click();
      if (process.env.GEWU_UI_EVIDENCE) await page.screenshot({path:join(process.env.GEWU_UI_EVIDENCE,'focus-collapsed.png')});
      for (const width of [400,700,1000,1400]) {
        await page.setViewportSize({width,height:900});
        if (width >= 1000) {
          const controls = await editor.locator('#export').evaluate(button => ({right:button.getBoundingClientRect().right,width:innerWidth}));
          expect(controls.right).toBeLessThanOrEqual(controls.width);
        }
        await editor.getByRole('button',{name:'Fit page',exact:true}).click();
        await expect.poll(() => editor.locator('#stage').evaluate(stage => {
          const r = stage.getBoundingClientRect(), c = document.querySelector('#canvas').getBoundingClientRect();
          const s = getComputedStyle(stage);
          return c.x >= r.x + parseFloat(s.paddingLeft) - 2 && c.right <= r.right - parseFloat(s.paddingRight) + 2
            && c.y >= r.y + parseFloat(s.paddingTop) - 2 && c.bottom <= r.bottom - parseFloat(s.paddingBottom) + 2;
        })).toBe(true);
      }
      await editor.getByRole('button',{name:'Properties',exact:true}).click();
      await expect(editor.locator('#inspector')).toBeVisible();
      const inspector = await editor.locator('#inspector').boundingBox();
      const canvas = await editor.locator('#canvas').boundingBox();
      expect(canvas.x + canvas.width).toBeLessThanOrEqual(inspector.x + 2);
      await editor.getByRole('button',{name:'100%',exact:true}).click();
      await expect.poll(() => editor.locator('#canvas').evaluate(c => c.clientWidth - c.querySelector('img').naturalWidth)).toBe(0);
      await editor.getByRole('separator',{name:'Resize slides'}).press('ArrowRight');
      await editor.getByRole('button',{name:'Slides',exact:true}).click();
      await expect(editor.locator('.slide-sidebar')).toHaveClass(/collapsed/);
      await expect.poll(() => page.evaluate(() => Object.keys(localStorage).filter(key=>key.startsWith('gewu.viewstate.v2:')).some(key => {
        const state=JSON.parse(localStorage.getItem(key));return state.slidesCollapsed===true && state.slidesWidth===180 && state.zoomMode==='actual';
      }))).toBe(true);
      await page.getByRole('button',{name:'Reload view',exact:true}).click();
      await expect(editor.locator('.slide-sidebar')).toHaveClass(/collapsed/);
      await expect(editor.locator('#canvas img.frame')).toBeVisible({timeout:120000});
      await expect(editor.getByRole('button',{name:'Properties',exact:true})).toHaveAttribute('aria-expanded','true');
      await expect.poll(() => editor.locator('#canvas').evaluate(c => c.clientWidth - c.querySelector('img').naturalWidth)).toBe(0);
    } finally { await fixture.close(); }
  });
  test('edits a deck on the canvas and downloads PowerPoint', async ({page}) => {
    test.setTimeout(300000);
    const fixture = await startFixture({settings:{python:process.env.MANIMBLE_ENGINE_PYTHON, engineRoot:process.env.MANIMBLE_ENGINE_ROOT}});
    try {
      await cp(new URL('../fixtures/deck/', import.meta.url), join(fixture.root, 'deck'), {recursive: true});
      await page.goto(fixture.url);
      await expect(page.getByRole('textbox', {name:'Message'})).toBeEnabled();

      const reveal = page.getByRole('button', {name:'Show files'});
      if (await reveal.isVisible()) await reveal.click();
      await page.getByRole('tab', {name:'PREVIEW'}).click();
      page.once('dialog', dialog => dialog.accept('deck'));
      await page.locator('.plugin-row').filter({hasText:'Manimble'}).getByRole('button', {name:'Open…', exact:true}).click();

      // The application's own editor is the landing view, not a tool console.
      const editor = page.frameLocator('iframe[title="Slide editor"]');
      const slides = editor.getByRole('navigation', {name:'Slides'}).getByRole('button');
      const source = () => readFile(join(fixture.root, 'deck/slides.py'), 'utf8');
      await expect(slides).toHaveCount(1, {timeout:120000});
      await expect(editor.locator('#canvas img.frame')).toHaveAttribute('src', /plugin-data/);
      await expect(editor.locator('#status')).toContainText('Intro · 1 build', {timeout:120000});

      // Two objects on the slide, the text on top of the circle: marquee-select
      await editor.getByRole('button',{name:'Properties',exact:true}).click();
      // both (a click would only reach the topmost box) and group them.
      await expect(editor.locator('.hit')).toHaveCount(2);
      const canvas = await editor.locator('#canvas').boundingBox();
      await page.mouse.move(canvas.x + 4, canvas.y + 4);
      await page.mouse.down();
      await page.mouse.move(canvas.x + canvas.width - 4, canvas.y + canvas.height - 4, {steps: 12});
      await page.mouse.up();
      await expect(editor.getByRole('heading', {name:'2 selected'})).toBeVisible();
      await editor.getByRole('button', {name:'Group', exact:true}).click();
      await expect.poll(source, {timeout:60000}).toMatch(/Group\(/);
      await editor.getByRole('button', {name:'Undo', exact:true}).click();
      await expect.poll(source, {timeout:60000}).not.toMatch(/Group\(/);

      // Clicking empty space clears the selection; a plain click inside an
      // existing selection keeps it whole, like the desktop app.
      await page.mouse.click(canvas.x + 4, canvas.y + 4);
      await expect(editor.getByRole('heading', {name:'Selection'})).toBeVisible();
      const label = editor.locator('.hit[aria-label^="text"]');
      await label.click();
      await expect(editor.locator('#f-size')).toBeVisible();

      // Dragging moves it; alt keeps snapping out of the way.
      const before = await source();
      const box = await label.boundingBox();
      const oid = await label.getAttribute('data-oid');
      const pixels = editor.locator(`#layers .sprite[data-oid="${oid}"]`);
      const originLeft = await pixels.evaluate(node => node.style.left);
      await page.keyboard.down('Alt');
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width / 2 + 90, box.y + box.height / 2 + 40, {steps: 12});
      // The object's own pixels follow the pointer, before any server reply.
      await expect.poll(() => pixels.evaluate(node => node.style.transform)).toMatch(/translate/);
      await page.mouse.up();
      await page.keyboard.up('Alt');
      // After the drop the layer stays where it was put: the optimistic record
      // carries the new geometry, so the old render cannot snap it back.
      await expect.poll(() => pixels.evaluate(node => node.style.left)).not.toBe(originLeft);
      await expect.poll(() => pixels.evaluate(node => node.style.transform)).toBe('none');
      await expect.poll(source, {timeout:60000}).not.toBe(before);
      // The move must survive its verification render, not be rolled back.
      await expect(editor.locator('#status')).toHaveText('Saved Intro', {timeout:120000});
      await expect(editor.locator('#undo')).toBeEnabled();
      expect(await source()).toMatch(/\.shift\(/);

      // The inspector edits the selected object through the same engine op.
      await editor.locator('#f-size').fill('72');
      await editor.locator('#f-size').press('Enter');
      await expect.poll(source, {timeout:60000}).toMatch(/font_size=72/);

      await expect(editor.locator('#status')).toHaveText('Saved Intro', {timeout:120000});
      await expect(editor.locator('#f-size')).toHaveValue('72');
      const originalBox = await label.boundingBox();
      await label.dblclick();
      const inline = editor.locator('#inline');
      await expect(inline).toBeFocused();
      // Editing text should cover the rendered glyphs, not shrink to tiny type.
      const inkWidth = await inline.evaluate(area => {
        const context = document.createElement('canvas').getContext('2d');
        context.font = getComputedStyle(area).font;
        return context.measureText(area.value).width;
      });
      expect(inkWidth).toBeGreaterThan(originalBox.width * 0.8);
      expect(inkWidth).toBeLessThan(originalBox.width * 1.2);
      await inline.fill('Edited without shrinking');
      // Layout/zoom updates must not throw away an uncommitted text draft.
      await page.setViewportSize({width:1400, height:900});
      await expect(inline).toHaveValue('Edited without shrinking');
      await inline.press('Control+Enter');
      await expect(editor.locator('#status')).toHaveText('Saved Intro', {timeout:120000});
      await expect(label).toHaveAttribute('aria-label', 'text Edited without shrinking');
      await expect(editor.locator('#f-size')).toHaveValue('72');
      const colour = editor.getByLabel('Colour', {exact:true});
      await expect(colour).toHaveAttribute('type', 'color');
      await colour.fill('#ff8800');
      await expect.poll(source, {timeout:60000}).toMatch(/#ff8800/i);

      await editor.getByRole('button', {name:'Duplicate'}).click();
      await expect(slides).toHaveCount(2, {timeout:120000});
      await editor.getByRole('button', {name:'Delete slide'}).click();
      await expect(slides).toHaveCount(1, {timeout:120000});
      await editor.getByRole('button', {name:'Undo'}).click();
      await expect(slides).toHaveCount(2, {timeout:120000});
      expect(await source()).toMatch(/class \w*Copy\d*\(/);

      await editor.getByRole('button', {name:'Export PPTX'}).click();
      const download = editor.locator('#download');
      await expect(download).toBeVisible({timeout:180000});
      const response = await page.request.get(new URL(await download.getAttribute('href'), page.url()).href);
      expect(response.ok()).toBe(true);
      expect((await response.body()).subarray(0, 2).toString()).toBe('PK');
    } finally {
      await fixture.close();
    }
  });
}
