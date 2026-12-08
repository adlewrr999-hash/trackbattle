'use strict';

async function openAiLab(){
    const dialog=document.createElement('dialog');
    dialog.className='music-collection ai-lab';
    document.body.append(dialog);
    dialog.onclose=()=>dialog.remove();
    dialog.innerHTML=`<header class="section-top"><h2>TrackBattle AI Lab</h2><button data-close>Закрыть</button></header>
    <p data-notice role="status"></p><form class="collection-controls"><input type="search" name="q" placeholder="Поиск записи"><select name="state" aria-label="Статус разметки">${choicesHtml({pending:'Очередь проверки',confirmed:'Размеченные',insufficient:'Недостаточно данных',all:'Все записи'})}</select><select name="category" aria-label="Проверенная категория"><option value="">Все категории</option>${Object.values(axes).map(choicesHtml).join('')}</select><button>Найти</button></form>
    <div data-body></div>`;
    const q=s=>dialog.querySelector(s),form=q('form'),notice=q('[data-notice]'),box=q('[data-body]');
    q('[data-close]').onclick=()=>dialog.close();
    let offset=0,sequence=0;
    async function mutate(fn){
        try{await fn();await load();}catch(e){notice.textContent=e.message;}
    }
    async function load(){
        const request=++sequence,params=new URLSearchParams(new FormData(form));params.set('after',offset);
        notice.textContent='Загрузка…';
        try{
            const data=await api('/api/ai/lab?'+params);
            if(request!==sequence||!dialog.open)return;
            notice.textContent=`Записей в каталоге: ${data.total} · Проанализировано: ${data.analyzed} · Размечено: ${data.labels.confirmed||0} · Недостаточно данных: ${data.labels.insufficient||0}`;
            box.innerHTML=`${data.coverage?`<p>Дискографии в базе: ${data.coverage.started} · Обход завершён: ${data.coverage.completed} · Есть продолжение: ${data.coverage.interrupted}</p>`:''}<details><summary>Обучающие данные · MusicBrainz CC0</summary><p>${data.distribution.map(r=>esc((axes[r.axis]?.[r.label]||r.label)+' · '+r.n)).join(' / ')||'Проверенных категорий пока нет.'}</p></details>
            <button data-backfill>Проанализировать следующие 75 записей</button><h3>Ручная разметка</h3>${data.queue.map((r,i)=>`<article><label><input type="checkbox" data-row="${i}"> ${esc(r.title)} · ${esc(r.artist)}</label><details><summary>Данные и основания</summary><small>${esc([r.metadata.album,r.metadata.date,r.metadata.length?r.metadata.length+' мс':'',...(r.metadata.isrcs||[])].filter(Boolean).join(' · '))}</small><p>${esc(r.analysis.flags.join(' · '))}</p><p>${esc(r.analysis.suggestions.map(k=>axes.version[k]).join(', '))}</p>${r.facets.evidence.map(e=>`<small>${esc([axes[e.axis]?.[e.value],levels[e.confidence],e.reason].join(' · '))}</small>`).join('')}<a target="_blank" rel="noopener noreferrer" href="${esc(safeUrl(r.url))}">Источник ↗</a></details></article>`).join('')||'<p>Записей для этих условий нет.</p>'}
            <div class="actions"><button data-prev ${offset?'':'disabled'}>Назад</button><button data-next ${data.more?'':'disabled'}>Далее</button></div>
            <label>Проверяемая характеристика<select data-axis>${choicesHtml(axisNames)}</select></label><div data-labels class="checks"></div>
            <label>Основание<input data-evidence maxlength="500" placeholder="Источник или причина решения"></label>
            <div class="actions"><button data-preview>Проверить выбранные</button><button data-unknown>Недостаточно данных</button></div><div data-confirm></div>
            <details><summary>Совпадения и связи версий · ${data.relations.length}</summary>${data.relations.map((r,i)=>`<article>${esc(r.name_a+' / '+r.name_b+' · '+r.kind+' · '+r.decision)}<small>${esc(JSON.parse(r.evidence).reason)}</small><button data-rel="${i}" value="confirmed">Подтвердить связь</button><button data-rel="${i}" value="rejected">Отклонить</button><button data-rel="${i}" value="pending">Вернуть на проверку</button></article>`).join('')||'Новых кандидатов нет.'}</details>
            <details><summary>Профили исполнителей · ${data.identity.length}</summary>${data.identity.map(r=>`<p>${esc(r.left_id)} / ${esc(r.right_id)}<small>Одна профильная ссылка · ${esc(r.url)}</small></p>`).join('')||'Совпадений профильных ссылок не найдено.'}</details>
            <details><summary>Модели и качество</summary><p>Активна: ${esc(data.active==='rules'?data.rules:data.active)}</p>${data.models.map((m,i)=>`<article><strong>${esc(m.id.slice(0,16))}</strong> · ${esc(new Date(m.created*1000).toLocaleDateString('ru-RU'))}<p>Обучение / валидация / тест: ${esc(m.report.sizes.join(' / '))} · ${esc(m.report.ms_per_record)} мс/запись</p>${Object.entries(m.report.test).map(([k,v])=>`<small>${esc(axes.version[k])} · precision ${esc(v.hybrid.precision.toFixed(2))} · recall ${esc(v.hybrid.recall.toFixed(2))} · F1 ${esc(v.hybrid.f1.toFixed(2))} · F1 правил ${esc(v.rules.f1.toFixed(2))} · FP/FN ${esc(v.hybrid.fp)}/${esc(v.hybrid.fn)}</small>`).join('')}<button data-model="${i}" ${m.report.eligible?'':'disabled'}>Активировать</button></article>`).join('')||'Проверенных обученных моделей пока нет. Метрики появятся после независимой оценки.'}<button data-rules ${data.active==='rules'?'disabled':''}>Вернуться к правилам</button></details>
            <details><summary>Модерация и история</summary>${data.proposals.map((r,i)=>`<article>${esc([r.action,r.left_id,r.right_id,r.reason].join(' · '))}<button data-proposal="${i}" value="yes">Принять</button><button data-proposal="${i}" value="no">Отклонить</button></article>`).join('')}${data.moderation.map(r=>`<p>${esc(r.status+' · '+r.recording)}<small>${esc(r.patch)}</small></p>`).join('')}${data.audit.map(r=>`<p>${esc(r.kind+' · '+r.item)}<small>${esc(new Date(r.created*1000).toLocaleString('ru-RU'))}</small></p>`).join('')||'Действий пока нет.'}</details>`;
            const axis=q('[data-axis]'),labels=q('[data-labels]'),confirmBox=q('[data-confirm]');
            const clearPreview=()=>confirmBox.replaceChildren();
            box.oninput=clearPreview;
            axis.onchange=()=>{labels.innerHTML=Object.entries(axes[axis.value]).map(([k,v])=>`<label><input type="checkbox" value="${k}"> ${esc(v)}</label>`).join('');};
            axis.value='version';axis.onchange();
            async function preview(unknown){
                clearPreview();
                const refs=[...box.querySelectorAll('[data-row]:checked')].map(b=>data.queue[+b.dataset.row]).map(({id,fingerprint,revision})=>({id,fingerprint,revision}));
                const values=[...labels.querySelectorAll(':checked')].map(b=>b.value);
                const body={items:refs,decision:unknown?'insufficient':'confirmed',labels:unknown?{}:{[axis.value]:values},evidence:q('[data-evidence]').value};
                try{
                    const plan=await api('/api/ai/lab/labels',body);
                    confirmBox.textContent=plan.titles.join(' / ')+' · '+(unknown?'Недостаточно данных':values.map(v=>axes[axis.value][v]).join(', '));
                    const b=document.createElement('button');b.textContent='Подтвердить разметку';confirmBox.append(b);
                    b.onclick=()=>{b.disabled=true;mutate(()=>api('/api/ai/lab/labels',{...body,preview:plan.preview}));};
                }catch(e){notice.textContent=e.message;}
            }
            q('[data-preview]').onclick=()=>preview(false);q('[data-unknown]').onclick=()=>preview(true);
            q('[data-backfill]').onclick=()=>mutate(()=>api('/api/ai/lab/backfill',{}));
            q('[data-prev]').onclick=()=>{offset-=25;load();};q('[data-next]').onclick=()=>{offset+=25;load();};
            box.querySelectorAll('[data-rel]').forEach(b=>b.onclick=()=>{const r=data.relations[+b.dataset.rel];mutate(()=>api('/api/ai/lab/relations',{left:r.left_id,right:r.right_id,kind:r.kind,decision:b.value}));});
            box.querySelectorAll('[data-proposal]').forEach(b=>b.onclick=()=>mutate(()=>api('/api/ai/lab/proposals/'+data.proposals[+b.dataset.proposal].id,{approve:b.value==='yes'})));
            box.querySelectorAll('[data-model]').forEach(b=>b.onclick=()=>mutate(()=>api('/api/ai/lab/models',{version:data.models[+b.dataset.model].id})));
            q('[data-rules]').onclick=()=>mutate(()=>api('/api/ai/lab/models',{version:'rules'}));
        }catch(e){notice.textContent=e.message;}
    }
    form.onsubmit=e=>{e.preventDefault();offset=0;load();};
    dialog.showModal();await load();
}
