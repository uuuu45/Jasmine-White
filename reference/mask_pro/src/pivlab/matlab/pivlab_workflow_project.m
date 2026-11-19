function project=pivlab_workflow_project(action,varargin)
% Durable, explicitly reopenable projects. No image or velocity arrays embedded.
switch action
    case 'create'
        jobs=varargin{1}; continueOnError=varargin{2}; filename='';
        if numel(varargin)>=3, filename=varargin{3}; end
        assert(iscell(jobs) && ~isempty(jobs),'workflow:Project','项目至少需要一个工况。');
        stamp=char(datetime('now','TimeZone','Asia/Shanghai','Format','yyyyMMdd_HHmmss_SSS'));
        if isempty(filename)
            folder=fullfile(pivlab_workflow_output(jobs{1}.imageDir),'workflow_logs',['project_' stamp]);
            filename=fullfile(folder,'project.mat');
        end
        folder=fileparts(filename); if ~isfolder(folder), mkdir(folder); end
        items=repmat(struct('index',0,'imageDir','','status','pending','outputDir','',...
            'logDir','','completedStage',0,'imageCount',0,'pairCount',0,'error',''),1,numel(jobs));
        for k=1:numel(jobs)
            current=jobs{k};
            current.outputRoot=pivlab_workflow_output(current.imageDir);
            if ~isfield(current,'selectedImages'), current.selectedImages={}; end
            try
                current.selectedImages=pivlab_workflow_images(current);
            catch
                % Keep invalid jobs so the configured failure policy can report them.
            end
            jobs{k}=current; items(k).index=k; items(k).imageDir=current.imageDir;
        end
        project=struct('schemaVersion',2,'requiredLastStage',8,'id',stamp,'projectFile',filename,'summaryDir',folder,...
            'createdAt',now_text(),'updatedAt',now_text(),'status','ready','total',numel(jobs),...
            'completed',0,'failed',0,'currentIndex',0,'continueOnError',logical(continueOnError),...
            'jobs',{jobs},'items',items);
        project=pivlab_workflow_project('save',project);
    case 'save'
        project=upgrade_project(varargin{1});
        if numel(varargin)>=2 && ~isempty(varargin{2})
            project.projectFile=varargin{2}; project.summaryDir=fileparts(project.projectFile);
        end
        previousFile=project.projectFile;
        complete=strcmp(project.status,'completed') && all([project.items.completedStage]>=8) && ...
            all(strcmp({project.items.status},'completed'));
        project.projectFile=pivlab_workflow_project_path(previousFile,complete);
        if ~strcmp(previousFile,project.projectFile) && isfile(project.projectFile)
            existing=pivlab_workflow_load_state(project.projectFile,'project');
            assert(strcmp(existing.id,project.id),'workflow:ProjectName',...
                '完成标记对应的文件已属于其他项目：%s',project.projectFile);
        end
        project.updatedAt=now_text();
        pivlab_workflow_atomic_save(project.projectFile,'project',project);
        % JSON is inspectable; the MAT file is the authoritative recovery state.
        try
            jsonFile=[project.projectFile '.json']; temporary=[jsonFile '.tmp'];
            fid=fopen(temporary,'w','n','UTF-8');
            if fid~=-1
                fprintf(fid,'%s',jsonencode(project,'PrettyPrint',true)); fclose(fid);
                movefile(temporary,jsonFile,'f');
            end
        catch
        end
        if ~strcmp(previousFile,project.projectFile)
            % Commit the new authoritative state before retiring its old name.
            if isfile([previousFile '.bak'])
                movefile([previousFile '.bak'],[project.projectFile '.bak'],'f');
            end
            if isfile(previousFile), delete(previousFile); end
            if isfile([previousFile '.json']), delete([previousFile '.json']); end
        end
        directory=state_directory();
        pivlab_workflow_atomic_save(fullfile(directory,'recent_project.mat'),'projectFile',project.projectFile);
    case 'read'
        filename=char(varargin{1});
        if ~isfile(filename) && ~isfile([filename '.bak'])
            alternate=pivlab_workflow_project_path(filename,~endsWith(erase(filename,'.mat'),'_已完成'));
            if isfile(alternate) || isfile([alternate '.bak']), filename=alternate; end
        end
        [project,source]=pivlab_workflow_load_state(filename,'project');
        assert(isstruct(project) && isfield(project,'schemaVersion') && ismember(project.schemaVersion,[1 2]) && ...
            isfield(project,'jobs') && isfield(project,'items') && numel(project.jobs)==numel(project.items),...
            'workflow:Project','不是支持的 PIVlab 工作流项目。');
        project.projectFile=filename; project.summaryDir=fileparts(filename);
        if ~strcmp(source,filename), project.recoveredFromBackup=true; end
        project=upgrade_project(project);
    case 'upgrade'
        project=upgrade_project(varargin{1});
    case 'recent'
        project=[];
        try
            filename=pivlab_workflow_load_state(fullfile(state_directory(),'recent_project.mat'),'projectFile');
            project=pivlab_workflow_project('read',filename);
            if strcmp(project.status,'completed'), project=[]; end
        catch
            project=[];
        end
    case 'from_session'
        filename=varargin{1};
        vars=load(filename,'workflow_config','workflow_stage','filepath');
        assert(isfield(vars,'workflow_config') && isfield(vars,'filepath'),...
            'workflow:Project','请选择本工具保存的项目或分步骤 Session。');
        current=vars.workflow_config;
        current.selectedImages=unique(vars.filepath,'stable'); current.maxImages=Inf;
        project=pivlab_workflow_project('create',{current},true);
        project.items(1).outputDir=fileparts(filename);
        [~,runName]=fileparts(fileparts(filename));
        project.items(1).logDir=fullfile(pivlab_workflow_output(current.imageDir),'workflow_logs',runName);
        project.items(1).status='paused'; project.status='paused';
        if isfield(vars,'workflow_stage'), project.items(1).completedStage=vars.workflow_stage.number; end
        project=pivlab_workflow_project('save',project);
    otherwise
        error('workflow:ProjectAction','Unknown project operation.');
end
end

function project=upgrade_project(project)
assert(ismember(project.schemaVersion,[1 2]),'workflow:Project','项目版本不支持。');
project.schemaVersion=2; project.requiredLastStage=8;
needsExport=false;
for k=1:numel(project.items)
    if strcmp(project.items(k).status,'completed') && project.items(k).completedStage<8
        project.items(k).status='export_pending'; needsExport=true;
    end
end
project.completed=nnz(strcmp({project.items.status},'completed'));
project.failed=nnz(strcmp({project.items.status},'failed'));
if needsExport && ismember(project.status,{'completed','completed_with_errors'})
    project.status='paused';
end
end

function directory=state_directory()
directory=getenv('PIVLAB_WORKFLOW_STATE_DIR');
if isempty(directory), directory=fullfile(getenv('LOCALAPPDATA'),'PIVlabWorkflow','recovery'); end
if ~isfolder(directory), mkdir(directory); end
end
function value=now_text()
value=char(datetime('now','TimeZone','Asia/Shanghai','Format','yyyy-MM-dd HH:mm:ss.SSS Z'));
end
