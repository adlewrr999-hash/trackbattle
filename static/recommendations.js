'use strict';

// Local, opt-in analytics. Never consumed by bracket creation or voting.
function preferenceRatings(tournaments){
    const ratings=new Map(),artists=new Map();
    const sorted=tournaments.filter(t=>!t.community&&!t.rotation).slice().sort((a,b)=>a.updated-b.updated||String(a.id).localeCompare(String(b.id)));
    for(const tournament of sorted){
        const tracks=new Map([...(tournament.tracks||[]),...(tournament.substitutes||[])].map(t=>[t.id,t]));
        for(const round of tournament.rounds||[])for(const match of round.matches||[]){
            if(!Number.isFinite(match.score)||match.score<0||match.score>100)continue;
            const pair=[tracks.get(match.a),tracks.get(match.b)];
            if(pair.some(t=>!t))continue;
            const rows=pair.map(t=>ratings.get(t.id)||{id:t.id,title:t.title,artist:t.artist,value:1500,games:0});
            const expected=1/(1+10**((rows[1].value-rows[0].value)/400));
            const delta=24*(match.score/100-expected);
            rows.forEach((r,i)=>{
                r.value+=i?-delta:delta;r.games++;ratings.set(r.id,r);
                for(const key of pair[i].artistIds||[]){
                    const a=artists.get(key)||{sum:0,count:0};
                    a.sum+=i?100-match.score:match.score;a.count++;artists.set(key,a);
                }
            });
        }
    }
    return {ratings,artists};
}
// Preview strategies consume snapshots and return proposed pairs. Tournament state is never passed for writing.
function practicePairs(tracks,mode,ratings){
    const unique=[...new Map(tracks.map(t=>[t.id,t])).values()];
    let first=[],second=[];
    if(mode==='close'){
        first=unique.filter(t=>ratings.has(t.id)).sort((a,b)=>ratings.get(a.id).value-ratings.get(b.id).value);
        return first.filter((_,i)=>i%2===0&&first[i+1]).map((t,i)=>[t,first[2*i+1]]);
    }
    if(mode==='versions'){
        first=unique.filter(t=>facets(t).version.includes('original'));
        second=unique.filter(t=>facets(t).version.includes('remix'));
    }else if(mode==='eras'){
        const dated=unique.filter(t=>year(t)).sort((a,b)=>year(a)-year(b));
        first=dated.slice(0,Math.floor(dated.length/2));
        second=dated.slice(Math.ceil(dated.length/2)).reverse();
    }
    const pairs=[];
    for(let i=0;i<Math.min(first.length,second.length);i++){
        if(first[i].id!==second[i].id && (mode!=='eras'||year(first[i])!==year(second[i])))pairs.push([first[i],second[i]]);
    }
    return pairs;
}
function preferencePanel(){
    const panel=document.createElement('section');
    panel.className='panel';app.append(panel);
    function draw(){
        const enabled=get('tb-ui-settings',{}).personalRanking===true;
        panel.innerHTML=`<h2>Личный рейтинг треков</h2><label><input type="checkbox" ${enabled?'checked':''}> Учитывать мои сравнения</label>`;
        panel.querySelector('input').onchange=e=>{uiSettings.personalRanking=e.target.checked;put('tb-ui-settings',uiSettings);draw();};
        if(!enabled)return;
        const {ratings,artists}=preferenceRatings(get('tb-saved',[]));
        const top=[...ratings.values()].sort((a,b)=>b.value-a.value).slice(0,10);
        const candidates=draft.tracks.filter(t=>!ratings.has(t.id)).map(t=>({t,weight:Math.max(0,...(t.artistIds||[]).map(id=>{
            const a=artists.get(id);return a?(a.sum+100)/(a.count+2):0;
        }))})).filter(x=>x.weight>50).sort((a,b)=>b.weight-a.weight).slice(0,5);
        panel.insertAdjacentHTML('beforeend',`<p>Стартовая оценка Elo — 1500. Учитываются проценты из личных турниров треков.</p>${top.map(r=>`<div class="line"><span>${esc(r.title)} · ${esc(r.artist)}</span><small>${Math.round(r.value)} · сравнений: ${r.games}</small></div>`).join('')||'Пока нет сыгранных сравнений.'}
        ${candidates.length?`<h3>Ещё не сравнивали</h3><p>В текущем составе есть записи исполнителей, которым ты чаще отдавал больше 50%.</p>${candidates.map(({t})=>`<div>${esc(t.title)} · ${esc(t.artist)}</div>`).join('')}`:''}`);
        panel.insertAdjacentHTML('beforeend',`<details><summary>Предпросмотр тематических пар</summary><select aria-label="Режим пар">${choicesHtml({close:'Близкие личные оценки',versions:'Оригиналы и ремиксы',eras:'Разные годы'})}</select><p data-pairs></p></details>`);
        const select=panel.querySelector('select');
        select.onchange=()=>{const pairs=practicePairs(draft.tracks,select.value,ratings);
            panel.querySelector('[data-pairs]').textContent=pairs.slice(0,5).map(([a,b])=>a.title+' / '+b.title).join(' · ')||'В текущем составе пока нет подходящих пар.';};
        select.onchange();
    }
    draw();
}
