from pathlib import Path
import json, zipfile
root=Path(__file__).resolve().parents[1]
p=root/'plugin'
source=(root/'src/smart-range.js').read_text(encoding='utf-8').strip()
(p/'main.js').write_text('('+source+')(flux, "main", globalThis);\n',encoding='utf-8',newline='\n')
(p/'intercept.js').write_text('const smartRangeInstall = ('+source+');\nglobalThis.intercept = async function (ctx) {\n  const target = {};\n  smartRangeInstall(flux, "intercept", target);\n  return target.intercept(ctx);\n};\n',encoding='utf-8',newline='\n')
m=json.loads((p/'manifest.json').read_text(encoding='utf-8'))
# FluxDown v0.6.14 manifest.rs: TITLE_MAX_CHARS = 40 (Unicode scalar count).
for kind in ('commands','views','pageScripts'):
    for item in m.get('contributes',{}).get(kind,[]):
        title=item.get('title','')
        if not isinstance(title,str) or not 1 <= len(title) <= 40:
            raise ValueError(f"{kind}/{item.get('id')}: title must contain 1–40 Unicode characters")
out=root/'dist'/(m['identity']+'-'+m['version']+'.fxplug')
out.parent.mkdir(exist_ok=True)
with zipfile.ZipFile(out,'w',compression=zipfile.ZIP_STORED) as z:
    for name in ('manifest.json','main.js','intercept.js'):
        info=zipfile.ZipInfo(name,date_time=(1980,1,1,0,0,0))
        info.create_system=0
        info.external_attr=0x20
        z.writestr(info,(p/name).read_bytes())
with zipfile.ZipFile(out) as z:
    assert z.testzip() is None
    assert set(z.namelist())=={'manifest.json','main.js','intercept.js'}
print(out)
