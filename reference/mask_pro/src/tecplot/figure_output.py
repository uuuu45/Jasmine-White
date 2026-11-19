"""PNG quality variants and reproducible, lossless-source four-panel delivery."""
import hashlib
import json
from pathlib import Path

from src.tecplot.task_store import atomic_write,atomic_json,scope_path


def variants(options):
    normal=bool(options.get('png_normal',True));high=bool(options.get('png_high',False))
    result=[]
    if normal:result.append(('png',int(options.get('width',1600))))
    if high:result.append(('png_high',int(options.get('high_width',4000))))
    if not result:raise ValueError('请至少选择普通 PNG 或高分辨 PNG。')
    if any(not 300<=width<=8000 for _,width in result):raise ValueError('PNG 宽度应为 300–8000 px。')
    if normal and high and result[1][1]<=result[0][1]:raise ValueError('高分辨 PNG 宽度必须大于普通 PNG。')
    return result


def recipe_id(recipe):
    return hashlib.sha256(json.dumps(recipe,sort_keys=True,ensure_ascii=False).encode('utf-8')).hexdigest()[:16]


def readable_output(root,recipe,prefix,reserved_roots=(),reuse_guard=None):
    """Checksums remain internal; output folders describe mode, size and version."""
    import re
    root=Path(root);root.mkdir(parents=True,exist_ok=True)
    index_path=root/'versions.json'
    index=json.loads(index_path.read_text(encoding='utf-8')) if index_path.exists() else {}
    key=recipe_id(recipe)
    if key in index:
        name=index[key]
        if Path(name).name!=name:raise ValueError('Invalid figure version directory')
        if reuse_guard is None or reuse_guard(name):return root/name
    prefix=re.sub(r'[^\w+_-]+','_',prefix).strip('_')
    version=1
    def occupied(name):
        return name in index.values() or (root/name).exists() or any((Path(base)/name).exists() for base in reserved_roots)
    while occupied(f'{prefix}_v{version:03d}'):version+=1
    output=root/f'{prefix}_v{version:03d}';output.mkdir()
    index[key]=output.name;atomic_json(index_path,index)
    return output


def compose_four(paths,destination,width):
    from PIL import Image,ImageDraw,ImageFont
    from src.tecplot.tecplot_queue import digest,valid_png
    destination=Path(destination);state_path=destination.with_suffix('.json')
    identity=dict(panels=[digest(p) for p in paths],width=width,composition_version=1)
    if state_path.is_file() and destination.is_file():
        state=json.loads(state_path.read_text(encoding='utf-8'))
        if state.get('identity')==identity and valid_png(destination,width) and state.get('sha256')==digest(destination):return
    if len(paths)!=4:raise ValueError('A four-panel composition requires four PNGs')
    gap=max(8,round(width*.012));tile_width=(width-3*gap)//2
    with Image.open(paths[0]) as first:tile_height=round(first.height*tile_width/first.width)
    canvas=Image.new('RGB',(width,2*tile_height+3*gap),'white')
    fontsize=max(12,round(width*.014))
    fontpath=Path('C:/Windows/Fonts/arial.ttf')
    font=ImageFont.truetype(str(fontpath),fontsize) if fontpath.is_file() else ImageFont.load_default()
    for i,path in enumerate(paths):
        with Image.open(path) as original:
            if original.width<tile_width:raise ValueError('组合图源面板分辨率不足，禁止放大补像素。')
            tile=original.convert('RGB');tile.thumbnail((tile_width,tile_height),Image.Resampling.LANCZOS)
            x=gap+(i%2)*(tile_width+gap);y=gap+(i//2)*(tile_height+gap)
            canvas.paste(tile,(x,y));del tile
        ImageDraw.Draw(canvas).text((x+max(3,tile_width*.02),y+max(2,tile_height*.012)),f'({chr(97+i)})',fill='black',font=font)
    atomic_write(destination,lambda f:canvas.save(f,format='PNG'),binary=True)
    atomic_json(state_path,dict(identity=identity,sha256=digest(destination)))


def run_mean_figures(job,base,field,names,reference,mode,stop_path,notify,run_single,products,command_builder):
    from src.tecplot.tecplot_queue import digest
    import shutil
    options=job['options'];layout=options.get('figure_layout','independent')
    if layout not in ('independent','combined','both'):raise ValueError('未知的时均图排版。')
    qualities=variants(options)
    if layout!='independent' and min(w for _,w in qualities)<640:raise ValueError('组合 PNG 宽度至少为 640 px。')
    commands={stem:command_builder(names,reference,var,title,options.get('mean_ranges',{}).get(var,default),var=='magnitude')
              for _,stem,var,title,default in products}
    recipe=dict(version=1,template=digest(job['template']),data=digest(field),layout=layout,
                qualities=qualities,commands=commands,save_lpk=bool(options.get('save_lpk',False)))
    sizes='_'.join(f'{tag}{width}' for tag,width in qualities)
    output=readable_output(base/'figures',recipe,f'mean_four_{layout}_{sizes}');key=output.name;results=[]
    print('  Figure output: '+str(output),flush=True)
    for quality,width in qualities:
        panels=[]
        for folder,stem,var,title,default in products:
            if stop_path and Path(stop_path).exists():return dict(status='stopped',output=str(output),products=results)
            source=field.parent/(stem+'.dat')
            if not source.is_file() or digest(source)!=digest(field):shutil.copy2(field,source)
            public=layout in ('independent','both')
            render=output/quality/folder if public else base/'data/render'/key/quality/folder
            render_width=width if public else (width-3*max(8,round(width*.012)))//2
            opts=dict(options,width=render_width,export_mode='instantaneous',_plot_commands=commands[stem])
            subjob=dict(job,files=[source],session=None,output=render,options=opts)
            print(f'  {quality} {width}px: {title}',flush=True)
            results.append(run_single(subjob,mode,0,stop_path,lambda e:notify(dict(e,label=quality+' '+title,phase='mean_plot'))))
            panels.append(render/(stem+'.png'))
        if mode=='run' and layout in ('combined','both'):
            if stop_path and Path(stop_path).exists():return dict(status='stopped',output=str(output),products=results)
            compose_four(panels,output/quality/'mean_four.png',width)
    browse_output=None
    if mode=='run':
        from src.tecplot.result_browser import publish_mean_images
        browse_output=str(publish_mean_images(base,output,recipe))
    report=dict(status='generated' if mode=='generate' else 'complete',output=str(output),browse_output=browse_output,recipe=recipe,products=results)
    atomic_json(output/'figure_manifest.json',report)
    if mode=='run':atomic_json(base/'latest_figures.json',dict(output=str(output),browse_output=browse_output,layout=layout,qualities=qualities))
    return report


def run_instant_variants(job,mode,limit,stop_path,progress,run_single):
    from src.tecplot.tecplot_queue import digest,valid_png
    options=job['options'];qualities=variants(options)
    recipe=dict(version=1,template=digest(job['template']),session=digest(job['session']) if job['session'] else None,
                files=[(str(p),p.stat().st_size,p.stat().st_mtime_ns) for p in job['files']],qualities=qualities,
                save_lpk=bool(options.get('save_lpk',False)))
    sizes='_'.join(f'{tag}{width}' for tag,width in qualities)
    output=readable_output(job['output']/'instantaneous_figures',recipe,f'instantaneous_{sizes}')
    scope=scope_path(options,output)
    if scope and scope.is_file():
        wanted=set(json.loads(scope.read_text())['source_names']);files=[p for p in job['files'] if p.name in wanted]
    else:
        files=[p for p in job['files'] if any(not valid_png(output/tag/(p.stem+'.png'),w) or
               (options.get('save_lpk') and not (output/tag/(p.stem+'.lpk')).is_file()) for tag,w in qualities)]
        if limit:files=files[:limit]
        if scope:atomic_json(scope,dict(source_names=[p.name for p in files]))
    results=[]
    for tag,width in qualities:
        if stop_path and Path(stop_path).exists():return dict(case=job['case'],status='stopped',output=str(output))
        subjob=dict(job,files=files,output=output/tag,options=dict(options,width=width))
        results.append(run_single(subjob,mode,0,stop_path,progress))
    return dict(case=job['case'],status='generated' if mode=='generate' else 'complete',output=str(output),products=results)
