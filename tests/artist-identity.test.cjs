const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const A=vm.runInNewContext(fs.readFileSync(require.resolve('../static/artist-identity.js'),'utf8')+';ArtistIdentity',{URL});
const examples=[['GONE.Fludd','GONE FLUDD','Gonefludd'],['SALUKI','Saluki','Saluki'],['madk1d','MadK1d','Madk1d'],['mightymason','MIGHTYMASON','Mightymason'],['2hollis','2Hollis','2hollis'],['MISOGI','Misogi','Misogi'],['Kanye West','Ye','Kanye-west']];
for(const [name,alias,slug] of examples){
    const link='https://genius.com/artists/'+slug;
    const a={id:'11111111-1111-4111-8111-111111111111',name,source:'MusicBrainz',aliases:[alias],officialLinks:[link]};
    const b={id:'genius-42',name:alias,source:'Genius',geniusUrl:link,photo:'https://images.genius.com/fixture.jpg'};
    const verified=A.resolve([a,b],[],true);
    assert.equal(verified.result.length,1);
    const prior=A.entity([b],b.id);
    const reverse=A.resolve([prior,a],verified.found);
    assert.equal(reverse.result[0].entityId,verified.result[0].entityId);
    assert.equal(reverse.index.get(prior.entityId).entityId,verified.result[0].entityId);
    assert.equal(verified.result[0].fields.photo,b.id);
    assert.equal(verified.result[0].bySource.genius,b.id);
    // Identical and normalized names and even a matching country do not establish identity.
    assert.equal(A.resolve([{...a,officialLinks:[],country:'US'},{...b,country:'US'}],[],true).result.length,2);
    const other={...a,id:'22222222-2222-4222-8222-222222222222',officialLinks:[]};
    assert.equal(A.resolve([a,b,other],[],true).result.length,2);
    assert.equal(A.resolve([a,b,{...other,officialLinks:[link]}],[],true).result.length,3);
    const apart=A.decision(a,b,'apart','correction');
    assert.equal(A.resolve(verified.result,[apart],true).result.length,2);
    assert.equal(A.resolve([a,b],verified.found).found.length,0);
}
const p={id:'11111111-1111-4111-8111-111111111111',name:'A.B',country:'RU',titles:['Album entrance','Another planet']};
const q={...p,id:'genius-3',name:'a b'};
assert(A.evidence(p,q));
assert.equal(A.evidence(p,{...q,country:'US'}),'');
assert.equal(A.evidence({...p,officialLinks:['https://genius.com/artists/Other']},{...q,geniusUrl:'https://genius.com/artists/Ab'}),'');
console.log('Artist profile links, aliases, evidence, homonyms, ambiguities, split and cache passed');
