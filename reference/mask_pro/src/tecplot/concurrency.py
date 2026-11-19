"""One experiment owner, bounded native processes, independent case checkpoints."""
from concurrent.futures import ThreadPoolExecutor, as_completed
from contextlib import contextmanager
import ctypes
import os
import threading


class LicenseUnavailable(RuntimeError):
    pass


def available_memory():
    if os.name != 'nt':return 8*1024**3
    class Memory(ctypes.Structure):
        _fields_=[('length',ctypes.c_ulong),('load',ctypes.c_ulong)]+[(n,ctypes.c_ulonglong) for n in
            ('total','available','page_total','page_available','virtual_total','virtual_available','extended')]
    memory=Memory();memory.length=ctypes.sizeof(memory)
    return memory.available if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(memory)) else 8*1024**3


def worker_count(requested):
    if isinstance(requested,bool) or int(requested)!=requested or not 0<=requested<=32:
        raise ValueError('并发进程数应为 0–32 的整数；0 表示自动。')
    cores=os.cpu_count() or 1;free=available_memory()
    memory_limit=max(1,int(free//(2*1024**3)))
    if requested:
        # Manual choice is explicit; the conservative auto RAM estimate must
        # not silently turn every larger request into the same worker count.
        return max(1,min(int(requested),cores))
    desired=min(8,max(1,cores//2),max(1,int(free//(3*1024**3))))
    return max(1,min(desired,cores,memory_limit))


class RenderBudget:
    def __init__(self,workers):
        self.workers=workers;self.slots=threading.BoundedSemaphore(workers)
        self.pause=threading.Event()

    @contextmanager
    def slot(self):
        self.slots.acquire()
        try:yield
        finally:self.slots.release()


def execute_cases(jobs,run,mode,limit,stop_path,emit,save,workers,image_count):
    """Threads coordinate native processes; no two tasks own the same state path."""
    lock=threading.RLock();totals={j['case']:image_count(j) for j in jobs}
    completed={j['case']:0 for j in jobs};rows={};results={};fallback=False
    def stopped():return bool(stop_path and stop_path.exists())
    def notify(event):
        with lock:
            case=event.get('case')
            if event.get('case_total') is not None and case in completed:
                completed[case]=event['case_done']
                key=(case,event.get('product_index'),event.get('quality'),event.get('shard_index',0))
                if event.get('event')=='product_done':
                    for old in list(rows):
                        if old[:3]==key[:3]:rows.pop(old,None)
                elif event.get('event') in ('shard_done','chunk_done','emergency_stopped'):
                    rows.pop(key,None)
                else:
                    rows[key]={k:event.get(k) for k in ('case','label','width','event','done','pending','batch_done','batch_size','frames_per_second')}
                    if event.get('shard_index'):
                        rows[key].update(done=event.get('task_done'),pending=event.get('task_total'),
                                         label=str(event.get('label',''))+f" · 批 {event['shard_index']}/{event['shard_total']}")
            counters=dict(queue_done=sum(completed.values()),queue_total=sum(totals.values())) if sum(totals.values()) else {}
            emit(dict(event,**counters,
                      case_index=next((i+1 for i,j in enumerate(jobs) if j['case']==case),0),
                      case_count=len(jobs),parallel_workers=effective[0],worker_details=list(rows.values()),
                      aggregate_frames_per_second=sum(r.get('frames_per_second') or 0 for r in rows.values() if r.get('event')=='rendering')))
    effective=[workers]
    def attempt(count):
        budget=RenderBudget(count)
        def work(job):
            if stopped() or budget.pause.is_set():return dict(case=job['case'],status='stopped')
            options=dict(job['options'],parallel_workers=count,_render_budget=budget,_parallel_stop_event=budget.pause)
            try:
                result=run(dict(job,options=options),mode,limit,stop_path,notify)
                return result
            except LicenseUnavailable:
                budget.pause.set();raise
        license_error=False
        with ThreadPoolExecutor(max_workers=min(count,len(jobs))) as pool:
            futures={pool.submit(work,j):j for j in jobs}
            for future in as_completed(futures):
                job=futures[future]
                try:result=future.result()
                except LicenseUnavailable as exc:
                    license_error=True;result=dict(case=job['case'],status='failed',error=str(exc))
                except Exception as exc:
                    result=dict(case=job['case'],status='failed',error=str(exc))
                with lock:
                    results[job['case']]=result
                    if result.get('status') in ('complete','generated'):completed[job['case']]=totals[job['case']]
                    for key in list(rows):
                        if key[0]==job['case']:rows.pop(key)
                    save([results[j['case']] for j in jobs if j['case'] in results],count,license_error)
                    notify(dict(case=job['case'],event='case_finished',label=result.get('error',result['status'])))
        return license_error
    license_error=attempt(workers)
    if license_error and workers>1 and not stopped():
        fallback=True;effective[0]=1;rows.clear()
        notify(dict(event='parallel_fallback',label='并发许可不足，已保存检查点并回退单进程'))
        attempt(1)
    return [results[j['case']] for j in jobs if j['case'] in results],effective[0],fallback
