"""Explicit acquisition time versus display time; deterministic frame selection."""
import math
from fractions import Fraction


def plan(total,fps,camera_fps=None,decimate=False,start=1,limit=0,frame_step=1,target_seconds=None):
    fps=float(fps)
    camera_fps=float(camera_fps) if camera_fps is not None else None
    for name,value,minimum in [('起始图片序号',start,1),('导出源图片数',limit,0),('图片采集帧间隔',frame_step,1)]:
        if isinstance(value,bool) or int(value)!=value or value<minimum:raise ValueError(name+'必须为有效整数')
    if not math.isfinite(float(fps)) or fps<=0:raise ValueError('导出播放 FPS 必须为有限正数')
    if camera_fps is not None and (not math.isfinite(float(camera_fps)) or camera_fps<=0):raise ValueError('相机采集 FPS 必须为有限正数')
    if start>total:raise ValueError('起始图片序号超出该组图片数量')
    count=min(int(limit) or total,total-int(start)+1)
    indices=list(range(int(start)-1,int(start)-1+count))
    source_seconds=count*frame_step/camera_fps if camera_fps else None
    if decimate:
        if not camera_fps:raise ValueError('抽帧前必须填写相机采集 FPS')
        if target_seconds is not None:
            target_seconds=float(target_seconds)
            if not math.isfinite(target_seconds) or target_seconds<=0:raise ValueError('目标播放时长必须为有限正数')
            frames=Fraction(str(target_seconds))*Fraction(str(fps))
            size=(2*frames.numerator+frames.denominator)//(2*frames.denominator)
            if size<1 or (size<2 and count>1):raise ValueError('目标时长太短；多张源图至少导出 2 帧，才能保留首尾')
            if size>count:raise ValueError(f'目标需要 {size} 帧，但所选源图只有 {count} 张；抽帧不补帧，请缩短目标时长或降低视频 FPS（此 FPS 最长 {count/fps:.3f} 秒）')
            indices=[int(start)-1] if size==1 else [int(start)-1+(2*k*(count-1)+size-1)//(2*(size-1)) for k in range(size)]
        else:
            # Backward-compatible API path; existing queued selections stay frozen.
            ratio=Fraction(str(camera_fps))/int(frame_step)/Fraction(str(fps))
            if ratio<1:raise ValueError('导出 FPS 高于源图片有效帧率，无法只靠抽帧匹配原速；请降低导出 FPS 或选择保留全部帧')
            size=(count*ratio.denominator+ratio.numerator-1)//ratio.numerator
            indices=[int(start)-1+k*ratio.numerator//ratio.denominator for k in range(size)]
    seconds=len(indices)/fps
    result=dict(indices=indices,source_count=count,output_count=len(indices),output_seconds=seconds,
                source_seconds=source_seconds,speed=source_seconds/seconds if source_seconds else None,
                camera_fps=camera_fps,fps=fps,decimate=bool(decimate),start=int(start),limit=int(limit),frame_step=int(frame_step))
    if decimate and target_seconds is not None:result.update(target_seconds=target_seconds,selection_rule='uniform_endpoints_v1')
    return result
