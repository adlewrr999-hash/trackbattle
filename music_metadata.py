"""Conservative classification of provider metadata. Each conclusion retains its evidence."""
import re
import unicodedata

TRANSLIT = dict(zip("абвгдеёжзийклмнопрстуфхцчшщъыьэюя",
                    ("a","b","v","g","d","e","yo","zh","z","i","y","k","l","m","n","o","p","r","s","t","u","f","kh","ts","ch","sh","shch","","y","","e","yu","ya")))
VERSIONS = {
    'remix':r'remix(?:es)?|ремикс(?:ы|ов)?', 'alternate':r'alternat(?:e|ive)(?: version)?|early version|rough mix|ранний микс|og(?: version)?|альтернатив\w*|ранняя версия',
    'demo':r'demo|демо\w*|rough demo|черновик', 'instrumental':r'instrumental|инструментал\w*',
    'live':r'live|концерт\w*', 'acoustic':r'acoustic|акустич\w*',
    'snippet':r'snippet|short preview|отрывок|сниппет|снипет', 'extended':r'extended|расширенн\w*',
    'short':r'radio edit|short(?:ened)? version|сокращ[её]нн\w*',
    'sped':r'sped[ -]?up|ускоренн\w*', 'slowed':r'slowed|замедленн\w*',
    'remaster':r'remaster(?:ed)?|ремастер\w*','clean':r'clean(?: version)?','explicit':r'explicit(?: version)?',
}
STATUSES={'unreleased':r'unreleased|leak(?:ed)?|неиздан\w*|невышедш\w*|слив',
          'removed':r'deleted|removed|удал[её]н\w*','lost':r'lost(?: recording)?|утрачен\w*',
          'exclusive':r'exclusive|эксклюзив\w*'}
TYPES={'album':'Album','single':'Single','ep':'EP','mixtape':'Mixtape/Street','compilation':'Compilation'}
QUALIFIER=re.compile(r'\(([^()]*)\)|\[([^\[\]]*)\]|\s[–—-]\s(.+)$|\s\*([^*]+)\*?$')
FEATURE=re.compile(r'\s*[(\[]?\b(?:feat\.?|ft\.?|featuring)\s+.*$',re.I)


def fold(text):
    value=''.join(TRANSLIT.get(c,c) for c in unicodedata.normalize('NFKC',text).casefold())
    value=''.join(c for c in unicodedata.normalize('NFKD',value) if not unicodedata.combining(c))
    return ' '.join(re.findall(r'[^\W_]+',value))


def marker(pattern,text):
    return re.search(r'(?<!\w)(?:'+pattern+r')(?!\w)',text,re.I) is not None


def classify(track):
    title=track['title']
    parts=[next(p for p in m.groups() if p is not None) for m in QUALIFIER.finditer(title)]
    # Negations in source comments refer to a different version surprisingly often.
    context=' '.join(parts+[track.get('evidence','')])
    context=re.sub(r'\b(?:not (?:an? )?|не )(?:remix|demo|live|unreleased|leaked|ремикс|демо|слив)\b','',context,flags=re.I)
    result={k:[] for k in ('status','type','version','role')}
    evidence=[]
    def add(axis,value,confidence,reason):
        if value not in result[axis]:
            result[axis].append(value)
            evidence.append({'axis':axis,'value':value,'confidence':confidence,'reason':reason,'url':track.get('url','')})
    editions=track.get('editions',[])
    for ed in editions:
        kinds=ed.get('type','').split(' / ')
        for key,label in TYPES.items():
            if label in kinds:add('type',key,'high','Тип релиза · '+label)
        if ed.get('status') in ('Cancelled','Withdrawn'):
            value='unreleased' if ed['status']=='Cancelled' else 'removed'
            evidence.append({'axis':'status','value':value,'confidence':'low',
                             'reason':'Статус конкретного издания · '+ed['status'],'url':track.get('url','')})
        if ed.get('status')=='Official':
            add('status','official','high','MusicBrainz · официальный статус релиза')
    for key,pattern in VERSIONS.items():
        if marker(pattern,context):
            add('version',key,'medium','Пометка версии · '+context[:180])
    for key,pattern in STATUSES.items():
        if marker(pattern,context):
            # A title alone cannot certify removal, loss, or a platform takedown.
            if key in ('removed','lost') or key=='unreleased' and 'official' in result['status']:
                evidence.append({'axis':'status','value':key,'confidence':'low','reason':'Требует подтверждения · '+context[:180],'url':track.get('url','')})
            else:add('status',key,'medium','Пометка источника · '+context[:180])
    if not result['version']:add('version','original','low','Отдельная версия не обозначена')
    if not result['type']:add('type','unknown','low','Тип релиза не указан')
    if not result['status']:add('status','unconfirmed','low','Нет подтверждённого статуса релиза')
    if track.get('isCollaboration'):add('role','joint','high','Несколько участников в кредитах')
    if track.get('isGuest'):add('role','guest','high','Гостевой кредит исполнителя')
    elif track.get('creditsKnown',True) and track.get('artistIds') and track['artistIds'][0] in track.get('sourceArtists',[]):
        add('role','primary','high','Первый кредит записи')
    if not result['role']:add('role','unknown','low','Роль не установлена')
    def strip_version(m):
        part=next(p for p in m.groups() if p is not None)
        return '' if any(marker(p,part) for p in [*VERSIONS.values(),*STATUSES.values(),r'original version']) else m.group()
    base=FEATURE.sub('',QUALIFIER.sub(strip_version,title)).strip() or title
    return {**result,'baseTitle':base,'evidence':evidence}
