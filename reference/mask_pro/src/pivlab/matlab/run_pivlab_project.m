function project=run_pivlab_project(project,progressFcn,pauseFcn,projectChangedFcn)
% Resume a durable queue, adopting valid sessions committed before a crash.
if nargin<2, progressFcn=[]; end
if nargin<3, pauseFcn=[]; end
if nargin<4, projectChangedFcn=[]; end
if ischar(project) || isstring(project), project=pivlab_workflow_project('read',char(project)); end
project=pivlab_workflow_project('upgrade',project);
lock=pivlab_workflow_project_lock(project.projectFile); %#ok<NASGU>
project.status='running'; persist();
for index=1:numel(project.jobs)
    if pause_requested(), project.status='paused'; persist(); return; end
    project.currentIndex=index;
    project.items(index).status='running'; project.items(index).error=''; persist();
    emit(sprintf('工况 %d/%d：恢复已完成步骤，继续未完成部分。',index,numel(project.jobs)),index,'running');
    control=struct('onCheckpoint',@checkpoint_updated,'pauseFcn',pauseFcn);
    try
        result=run_pivlab_workflow(project.jobs{index},@(message)emit(message,index,'running'),...
            project.items(index).outputDir,control);
        project.items(index).status='completed';
        project.items(index).outputDir=result.outputDir; project.items(index).logDir=result.logDir;
        project.items(index).completedStage=8;
        project.items(index).imageCount=numel(result.imagePaths); project.items(index).pairCount=result.pairCount;
        emit(sprintf('工况 %d 完成；已完成检查点不会重复计算。',index),index,'completed');
    catch err
        if strcmp(err.identifier,'workflow:Paused')
            project.items(index).status='paused'; project.status='paused'; persist();
            emit('已保存项目并暂停；可关闭电脑，下次读取项目继续。',index,'paused'); return;
        end
        project.items(index).status='failed'; project.items(index).error=err.message;
        emit(sprintf('工况 %d 失败：%s',index,err.message),index,'failed'); persist();
        if ~project.continueOnError, project.status='stopped_on_error'; persist(); return; end
    end
    persist();
end
if project.failed>0, project.status='completed_with_errors'; else, project.status='completed'; end
persist();
    function checkpoint_updated(report,number)
        project.items(index).outputDir=report.outputDir; project.items(index).logDir=report.logDir;
        project.items(index).completedStage=number;
        project.items(index).imageCount=numel(report.imagePaths); project.items(index).pairCount=report.pairCount;
        persist();
    end
    function persist()
        project.completed=nnz(strcmp({project.items.status},'completed'));
        project.failed=nnz(strcmp({project.items.status},'failed'));
        project=pivlab_workflow_project('save',project);
        if ~isempty(projectChangedFcn), projectChangedFcn(project); end
    end
    function yes=pause_requested()
        yes=~isempty(pauseFcn) && pauseFcn();
    end
    function emit(message,index,status)
        if ~isempty(progressFcn), progressFcn(message,index,status); end
        drawnow;
    end
end
