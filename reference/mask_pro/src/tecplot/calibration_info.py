"""Read-only calibration metadata for the UI; does not change conversion code."""
import hashlib
import json
import math
import os
from pathlib import Path
import shutil
import struct
import subprocess
import tempfile
import zlib

import numpy as np

FIELDS = ('calxy','calu','calv','pointscali','realdist_string','time_inp_string',
          'displacement_only','x_axis_direction','y_axis_direction','offset_x_true',
          'offset_y_true','subtr_u','subtr_v')
CACHE_VERSION = 1


def read_mat5(path):
    blob=Path(path).read_bytes()
    if len(blob)<128 or blob[126:128] not in (b'IM',b'MI'):
        raise ValueError('Unsupported MAT format; install scipy or use a PIVlab v5/v7.3 session')
    order='<' if blob[126:128]==b'IM' else '>'
    def elements(data):
        pos=0
        while pos+8<=len(data):
            kind,size=struct.unpack_from(order+'II',data,pos)
            small_kind,small_size=struct.unpack_from(order+'HH',data,pos)
            if 0<small_size<=4 and small_kind<=18:
                yield small_kind,data[pos+4:pos+4+small_size];pos+=8
            else:
                if pos+8+size>len(data): raise ValueError('Truncated MAT element')
                yield kind,data[pos+8:pos+8+size]
                pos+=8+size if kind==15 else 8+((size+7)//8)*8
    types={1:'i1',2:'u1',3:'i2',4:'u2',5:'i4',6:'u4',7:'f4',9:'f8',12:'i8',13:'u8'}
    result={}
    def visit(data):
        for kind,payload in elements(data):
            if kind==15: visit(zlib.decompress(payload))
            elif kind==14:
                parts=list(elements(payload))
                if len(parts)<4: continue
                name=parts[2][1].decode('utf-8')
                if name not in FIELDS: continue
                flags=struct.unpack_from(order+'I',parts[0][1])[0]
                dims=struct.unpack(order+'i'*(len(parts[1][1])//4),parts[1][1])
                datatype,raw=parts[3]
                if flags&0x800: raise ValueError(f'{name} must be real')
                if flags&255==4:
                    if datatype in (1,2,16): value=raw.decode('utf-8')
                    elif datatype in (3,4,17): value=raw.decode('utf-16-le' if order=='<' else 'utf-16-be')
                    elif datatype==18: value=raw.decode('utf-32-le' if order=='<' else 'utf-32-be')
                    else: raise ValueError(f'Unsupported character encoding: {name}')
                    result[name]=value.rstrip('\0')
                elif datatype in types:
                    value=np.frombuffer(raw,dtype=np.dtype(order+types[datatype]))
                    if value.size!=math.prod(dims): raise ValueError(f'Invalid dimensions: {name}')
                    result[name]=value.reshape(dims,order='F')
    visit(blob[128:]);return result


def matlab_fields(path):
    candidates=[os.environ.get('TECPLOT_MATLAB_EXE'),shutil.which('matlab')]
    for base in ('C:/Program Files/MATLAB',):
        candidates.extend(str(p) for p in sorted(Path(base).glob('*/bin/matlab.exe'),reverse=True))
    exe=next((p for p in candidates if p and Path(p).is_file()),None)
    if not exe: raise ValueError('v7.3 MAT 需要 h5py 或已安装的 MATLAB。')
    quote=lambda p:str(p).replace("'","''")
    with tempfile.TemporaryDirectory(prefix='tecplot_calinfo_') as temp:
        output=Path(temp)/'metadata.json'
        fields=','.join("'"+name+"'" for name in FIELDS)
        code=(f"w=whos('-file','{quote(path)}');n=intersect({{{fields}}},{{w.name}});"
              f"s=load('{quote(path)}',n{{:}});f=fopen('{quote(output)}','w');fwrite(f,jsonencode(s));fclose(f);")
        startup=None
        if os.name=='nt':
            startup=subprocess.STARTUPINFO();startup.dwFlags|=subprocess.STARTF_USESHOWWINDOW;startup.wShowWindow=0
        process=subprocess.run([exe,'-batch',code],capture_output=True,timeout=180,startupinfo=startup)
        if process.returncode or not output.is_file():
            raise ValueError('MATLAB 读取失败：'+process.stdout.decode(errors='replace')[-1000:])
        return json.loads(output.read_text(encoding='utf-8'))


def read_values(path):
    with Path(path).open('rb') as f: prefix=f.read(128)
    if prefix.startswith(b'MATLAB 7.3 MAT-file') or prefix.startswith(b'\x89HDF'):
        try: import h5py
        except ImportError: return matlab_fields(path)
        with h5py.File(path,'r') as f:
            values={}
            for key in FIELDS:
                if key not in f: continue
                node=f[key];a=np.asarray(node)
                if a.ndim==2: a=a.T
                if node.attrs.get('MATLAB_class') in (b'char','char'):
                    values[key]=''.join(chr(int(v)) for v in a.ravel(order='F') if v)
                else: values[key]=a
            return values
    try: from scipy.io import loadmat
    except ImportError: return read_mat5(path)
    return loadmat(path,variable_names=list(FIELDS))


def describe_values(values):
    def number(key,default=None):
        value=values.get(key)
        if value is None: return default
        a=np.asarray(value)
        if a.size==0: return default
        if a.dtype.kind in 'US':
            text=''.join(a.ravel().astype(str)).strip()
            if not text:return default
        elif a.size==1: text=a.item()
        else: raise ValueError(key+' 必须是单个数值')
        try: result=float(text)
        except (TypeError,ValueError): raise ValueError(key+' 不是有效数字')
        if not math.isfinite(result): raise ValueError(key+' 不是有限数字')
        return result
    xy,u,v=(number(key) for key in ('calxy','calu','calv'))
    if xy is None or u is None or v is None or xy<=0 or u==0 or v==0:
        raise ValueError('Session 缺少有效的 calxy / calu / calv。')
    if xy==1 and abs(u)==1 and abs(v)==1:
        raise ValueError('Session 仍为默认校准因子，尚未应用物理校准。')
    notes=[];warnings=[];mm_per_px=xy*1000
    points=values.get('pointscali');reference_px=None
    if points is not None:
        a=np.asarray(points,dtype=float)
        if a.size:
            if a.shape==(2,2) and np.isfinite(a).all():
                distance=float(np.linalg.norm(a[1]-a[0]))
                if distance>0: reference_px=distance
            else: notes.append('参考线端点格式不可识别')
    length=number('realdist_string')
    if length is not None and length<=0: length=None
    derived_length=reference_px*mm_per_px if reference_px is not None else None
    if length is None:
        length=derived_length
        length_source='因子 × 参考线长度' if length is not None else 'Session 未保存参考长度或端点'
    elif derived_length is not None and not np.isclose(length,derived_length,rtol=1e-5,atol=1e-8):
        warnings.append(f'长度输入框为 {length:g} mm，与已应用因子不一致')
        length=derived_length;length_source='按已应用因子及参考线计算'
    else: length_source='Session 保存值（realdist_string）'
    entered_time=number('time_inp_string')
    displacement=number('displacement_only',0)!=0 or entered_time==0
    time_ms=0.0 if displacement else xy/abs(u)*1000
    time_source='位移模式' if displacement else 'calxy / |calu|'
    if entered_time is not None and not displacement:
        if np.isclose(time_ms,entered_time,rtol=1e-6,atol=1e-8): time_source='Session 保存值，已核对校准因子'
        else: warnings.append(f'时间输入框为 {entered_time:g} ms；显示已应用因子对应的间隔')
    if not np.isclose(abs(u),abs(v),rtol=1e-10,atol=0): warnings.append('u/v 校准系数不一致，当前导出脚本不支持')
    if displacement: warnings.append('位移模式无法输出 mm/s')
    if u<0 or v<0 or any(number(k,1)!=1 for k in ('x_axis_direction','y_axis_direction')):
        warnings.append('包含坐标反向，当前导出脚本不支持')
    if any(number(k,0)!=0 for k in ('offset_x_true','offset_y_true','subtr_u','subtr_v')):
        warnings.append('包含偏移或背景速度扣除，当前导出脚本不支持')
    return dict(px_per_mm=1/mm_per_px,mm_per_px=mm_per_px,calibration_length_mm=length,
                reference_length_px=reference_px,interval_ms=time_ms,length_source=length_source,
                time_source=time_source,notes=notes,warnings=warnings)


def read_calibration_info(path,cache_dir=None):
    path=Path(path).resolve()
    content_hash=hashlib.sha256(path.read_bytes()).hexdigest()
    cache=Path(cache_dir)/f'calibration_v{CACHE_VERSION}_{content_hash}.json' if cache_dir else None
    if cache and cache.is_file():
        try:
            record=json.loads(cache.read_text(encoding='utf-8'))
            if record.get('sha256')==content_hash and record.get('version')==CACHE_VERSION:
                info=describe_values(record['values'])
                return dict(info,session=str(path),sha256=content_hash)
        except (ValueError,KeyError,TypeError): pass
    values=read_values(path);info=describe_values(values)
    if cache:
        cache.parent.mkdir(parents=True,exist_ok=True)
        serializable={k:(v.tolist() if isinstance(v,np.ndarray) else v) for k,v in values.items() if k in FIELDS}
        record=dict(version=CACHE_VERSION,sha256=content_hash,values=serializable)
        tmp=cache.with_suffix('.'+str(os.getpid())+'.tmp');tmp.write_text(json.dumps(record,ensure_ascii=False),encoding='utf-8');tmp.replace(cache)
    return dict(info,session=str(path),sha256=content_hash)


if __name__=='__main__':
    import argparse
    p=argparse.ArgumentParser();p.add_argument('session',type=Path);p.add_argument('--cache-dir',type=Path)
    args=p.parse_args();print(json.dumps(read_calibration_info(args.session,args.cache_dir),ensure_ascii=False,indent=2))
