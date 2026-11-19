function cleanup=pivlab_workflow_project_lock(filename)
% The OS releases this lock even if MATLAB crashes.
filename=pivlab_workflow_project_path(filename,false);
file=java.io.RandomAccessFile([filename '.lock'],'rw');
channel=file.getChannel();
try
    lock=channel.tryLock();
    assert(~isempty(lock),'workflow:ProjectBusy','项目正在其他 MATLAB 实例中运行，请勿同时恢复。');
catch err
    channel.close(); file.close();
    error('workflow:ProjectBusy','无法独占项目，可能已在另一实例中运行：%s (%s)',filename,err.message);
end
cleanup=onCleanup(@()release_lock(lock,channel,file));
end
function release_lock(lock,channel,file)
try, lock.release(); catch, end
try, channel.close(); catch, end
try, file.close(); catch, end
end
