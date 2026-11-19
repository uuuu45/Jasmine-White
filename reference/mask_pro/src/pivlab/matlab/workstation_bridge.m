function workstation_bridge(inputFile, action)
% JSON boundary for the existing MATLAB workflow. No analysis is reimplemented.
% This is a dedicated MATLAB process. Its new PIVlab/plot windows start
% minimized; the user's separately opened MATLAB instances are unaffected.
set(groot,'defaultFigureWindowState','minimized');
set(groot,'defaultFigureVisible','off');
data=jsondecode(fileread(inputFile));
isPreview=strcmp(action,'preview');
jobCount=numel(data.jobs);
if isPreview, jobCount=min(jobCount,1); end
jobs=cell(1,jobCount);
for k=1:jobCount
    if iscell(data.jobs), source=data.jobs{k}; else, source=data.jobs(k); end
    cfg=pivlab_workflow_config(); fields=fieldnames(source);
    for n=1:numel(fields), cfg.(fields{n})=source.(fields{n}); end
    if cfg.maxImages==0, cfg.maxImages=Inf; end
    cfg.roiStart=reshape(cfg.roiStart,1,[]);
    cfg.roiEnd=reshape(cfg.roiEnd,1,[]);
    cfg.passWindows=reshape(cfg.passWindows,1,[]);
    if isfield(cfg,'selectedImages') && isstring(cfg.selectedImages), cfg.selectedImages=cellstr(cfg.selectedImages); end
    cfg.outputRoot=pivlab_workflow_output(cfg.imageDir);
    cfg.showPivlab=false;
    jobs{k}=cfg;
end
if strcmp(action,'run')
    completedFile=pivlab_workflow_project_path(data.project,true);
    if isfile(data.project) || isfile([data.project '.bak']) || isfile(completedFile)
        project=pivlab_workflow_project('read',data.project);
    else
        project=pivlab_workflow_project('create',jobs,data.continueOnError,data.project);
    end
    for k=1:numel(project.jobs), project.jobs{k}.showPivlab=false; end
    project=run_pivlab_project(project,@progress,@()isfile(data.stop),@project_changed);
    result=struct('status',project.status,'project',project.projectFile);
else
    for k=1:numel(jobs)
        prepared=pivlab_workflow_prepare(jobs{k},~isPreview);
        if isPreview
            rgb=im2double(prepared.firstImage); if size(rgb,3)==1, rgb=repmat(rgb,1,1,3); end
            mask=prepared.maskBinary;
            red=rgb(:,:,1); red(mask)=0.6+0.4*red(mask); rgb(:,:,1)=red;
            for c=2:3, plane=rgb(:,:,c); plane(mask)=0.4*plane(mask); rgb(:,:,c)=plane; end
            rect=prepared.roiRect;
            if ~isempty(rect)
                x=round(rect(1)); y=round(rect(2)); xx=x+round(rect(3)); yy=y+round(rect(4));
                border=false(size(mask)); border(y:yy,[x xx])=true; border([y yy],x:xx)=true;
                for c=1:3, plane=rgb(:,:,c); plane(border)=double(c==2); rgb(:,:,c)=plane; end
            end
            imwrite(rgb,data.preview);
            fprintf('Preview image: %s\n',prepared.imagePaths{1});
        else
            fprintf('Checked %d/%d: %s; images=%d; pairs=%d\n',k,numel(jobs),jobs{k}.imageDir,numel(prepared.imagePaths),prepared.pairCount);
        end
    end
    result=struct('status','completed');
end
fid=fopen(data.result,'w','n','UTF-8'); assert(fid~=-1,'Cannot write result');
cleanup=onCleanup(@()fclose(fid)); %#ok<NASGU>
fprintf(fid,'%s',jsonencode(result));
    function project_changed(current)
        items=repmat(struct('name','','status','','done',0,'total',0),1,numel(current.jobs));
        for j=1:numel(current.jobs)
            plan=pivlab_workflow_stage_plan(current.jobs{j});
            [~,name]=fileparts(fileparts(current.jobs{j}.imageDir));
            items(j)=struct('name',name,'status',current.items(j).status,...
                'done',nnz(plan.ids<=current.items(j).completedStage),'total',plan.count);
        end
        value=struct('status',current.status,'project',current.projectFile,'items',items,...
            'done',sum([items.done]),'total',sum([items.total]));
        destination=data.progress; temporary=[destination '.tmp'];
        f=fopen(temporary,'w','n','UTF-8'); assert(f~=-1,'Cannot write progress');
        fprintf(f,'%s',jsonencode(value));fclose(f);movefile(temporary,destination,'f');
    end
end

function progress(message,index,status)
fprintf('[PIVlab %d %s] %s\n',index,status,message);
end
