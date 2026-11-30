import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {namedText} from '../reference-web/ui-core.js';
test('human domain prose links complete names, parents and history without partial-word or partial-emoji deception',()=>{
 const prior=globalThis.document;globalThis.document={createElement:()=>({})};
 try{const parts=[],node={append:(...v)=>parts.push(...v)};const text='nexus · seed.nexus; nexus. nexustest test.nexus 🚀🌕 🚀 <img onerror=evil>';
 namedText(node,text,['nexus','seed.nexus','🚀']);
 assert.deepEqual(parts.filter(v=>typeof v==='object').map(v=>[v.textContent,v.href]),[['nexus','/d/nexus'],['seed.nexus','/d/seed.nexus'],['nexus','/d/nexus'],['🚀','/d/'+encodeURIComponent('🚀')]]);
 assert.equal(parts.map(v=>typeof v==='string'?v:v.textContent).join(''),text);
 const source=readFileSync('reference-web/ui-render.js','utf8');assert.match(source,/nameLink\(h4,m\.name\)/);assert.match(source,/nameLink\(refundLine, a.name\)/);
 assert.match(readFileSync('reference-web/ui-search.js','utf8'),/nameLink\(kind,info.parent\)/);assert.match(readFileSync('reference-web/ui-domain.js','utf8'),/nameLink\(main,link\)/);
 }finally{globalThis.document=prior;}
});
test('Pages declares its enforceable meta policies and keeps GitHub/Mirror links in the footer with logos',()=>{
 const html=readFileSync('web/index.html','utf8'),terms=readFileSync('reference-web/terms.html','utf8'),[before,footer]=html.split('<footer>');
 const builder=readFileSync('src/pages-build.ts','utf8');assert.match(builder,/default-src 'none'; script-src 'self'/);assert.match(builder,/connect-src 'self' https:\/\/minepoa.com\/chain\/poa-mainnet-1\/api\/status https:\/\/minepoa.com\/chain\/poa-mainnet-1\/api\/network-facts/);assert.doesNotMatch(before,/http-equiv="Content-Security-Policy"/);assert.doesNotMatch(builder,/unsafe-inline|unsafe-eval|frame-ancestors/);assert.match(before,/<meta name="referrer" content="no-referrer"/);assert.match(terms,/<meta name="referrer" content="no-referrer"/);
 const beforeNoBackupLinks=before.replace(/<a[^>]+href="https:\/\/github\.com\/maximusmaximus\/poa-domains\/(?:tree|blob)\/(?:registry-backups(?:\/[^"]*)?|main\/docs\/PUBLIC-OWNERSHIP-BACKUPS\.md)"[^>]*>/g,'');
 assert.doesNotMatch(beforeNoBackupLinks,/<a[^>]+href="https:\/\/(?:github.com|maximusmaximus.github.io)/);assert.match(before,/href="\.\/registry\/"/);assert.match(before,/docs\/PUBLIC-OWNERSHIP-BACKUPS\.md/);assert.equal((footer.match(/class="github-mark"/g)??[]).length,1);assert.equal((footer.match(/class="window-mark"/g)??[]).length,1);assert.match(footer,/aria-label="poa-domains on GitHub"/);assert.doesNotMatch(footer,/>poa-domains on GitHub<\/span>/);assert.match(footer,/>Mirror<\/span>/);assert.doesNotMatch(html,/My\s+POA|roadmap|coming\s+soon|future\s+plans/i);
 assert.match(html,/100 POA/);assert.match(html,/1,000 POA/);assert.match(html,/2\.5% \(250 bps\)/);assert.match(html,/0 POA/);
});
