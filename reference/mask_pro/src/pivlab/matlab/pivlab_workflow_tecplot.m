function receipt=pivlab_workflow_tecplot(action,varargin)
% Native full-field Tecplot export with independently committed frame files.
switch action
    case 'verify'
        receipt=varargin{1};
        if ischar(receipt) || isstring(receipt)
            receipt=pivlab_workflow_load_state(char(receipt),'receipt');
        end
        assert(receipt.schemaVersion==1 && receipt.includeDerivatives && strcmp(receipt.status,'completed') && ...
            numel(receipt.frames)==receipt.pairCount,'workflow:TecplotIncomplete','Tecplot 导出清单未完成。');
        for frame=1:receipt.pairCount
            assert(valid_frame(receipt.frames(frame),receipt.outputDir,frame),...
                'workflow:TecplotIncomplete','Tecplot 第 %d 帧缺失或已改变，需补充导出。',frame);
        end
    case 'export'
        prepared=varargin{1}; logDir=varargin{2}; sourceSession=varargin{3};
        progressFcn=varargin{4}; pauseFcn=varargin{5};
        directory=pivlab_workflow_output(prepared.config.imageDir,'tecplot');
        if ~isfolder(directory), mkdir(directory); end
        exportGuard=pivlab_workflow_project_lock(fullfile(prepared.config.outputRoot,'workflow_logs','tecplot_export')); %#ok<NASGU>
        receiptFile=fullfile(logDir,'tecplot_export.mat');
        sourceHash=pivlab_workflow_file_hash(sourceSession);
        receipt=[];
        try
            previous=pivlab_workflow_load_state(receiptFile,'receipt');
            if previous.schemaVersion==1 && previous.pairCount==prepared.pairCount && ...
                    previous.includeDerivatives && strcmp(previous.sourceSHA256,sourceHash) && strcmp(previous.outputDir,directory)
                receipt=previous;
            end
        catch
        end
        if isempty(receipt)
            blank=struct('frame',0,'file','','gridSize',[],'rows',0,'bytes',0,'sha256','');
            receipt=struct('schemaVersion',1,'status','running','includeDerivatives',true,...
                'pairCount',prepared.pairCount,'outputDir',directory,'sourceSession',sourceSession,...
                'sourceSHA256',sourceHash,'manifestFile',receiptFile,...
                'frames',repmat(blank,1,prepared.pairCount));
        end
        handles=gui.gethand();
        set(handles.export_vort_tec,'Value',1); % Native "Include derivatives".
        gui.put('export_vort_tec',1);
        set(handles.smooth_mode,'Value',1); % Export the validated field without adding smoothing.
        % Derivative calculation otherwise opens a modal notice for masked NaNs.
        asciiText=get(handles.ascii_all,'String');
        restoreButton=onCleanup(@()set(handles.ascii_all,'String',asciiText)); %#ok<NASGU>
        set(handles.ascii_all,'String','Please wait...');
        gui.put('alreadydisplayed',1);
        gui.put('derived',cell(0,0));
        receipt.status='running'; persist();
        for frame=1:prepared.pairCount
            check_pause();
            if valid_frame(receipt.frames(frame),directory,frame)
                emit(sprintf('Tecplot %d/%d：已有 DAT 校验通过，跳过。',frame,prepared.pairCount));
                continue;
            end
            name=sprintf('PIVlab_%04d.dat',frame);
            pending=['.writing_' name]; destination=fullfile(directory,name);
            results=gui.retr('resultslist');
            gridSize=size(results{1,frame});
            clear results;
            export_frame(frame,pending,directory);
            validate_dat(fullfile(directory,pending),frame,gridSize);
            entry=struct('frame',frame,'file',name,'gridSize',gridSize,'rows',prod(gridSize),...
                'bytes',0,'sha256',pivlab_workflow_file_hash(fullfile(directory,pending)));
            info=dir(fullfile(directory,pending)); entry.bytes=info.bytes;
            movefile(fullfile(directory,pending),destination,'f');
            receipt.frames(frame)=entry;
            persist();
            emit(sprintf('Tecplot %d/%d：已导出并验证 %s（14 列，%d 个节点）。',...
                frame,prepared.pairCount,name,entry.rows));
            check_pause();
        end
        receipt.status='completed'; persist();
        receipt=pivlab_workflow_tecplot('verify',receipt);
    otherwise
        error('workflow:TecplotAction','Unknown Tecplot operation.');
end
    function persist()
        pivlab_workflow_atomic_save(receiptFile,'receipt',receipt);
    end
    function emit(message)
        if ~isempty(progressFcn), progressFcn(message); end
        drawnow;
    end
    function check_pause()
        if ~isempty(pauseFcn) && pauseFcn()
            error('workflow:Paused','已保存 Tecplot 逐帧导出进度，项目已暂停。');
        end
    end
end

function export_frame(frame,name,directory)
cleanup=onCleanup(@()gui.put('derived',cell(0,0))); %#ok<NASGU>
export.file_save(frame,name,directory,4);
end

function yes=valid_frame(entry,directory,frame)
yes=false;
try
    assert(entry.frame==frame && strcmp(entry.file,sprintf('PIVlab_%04d.dat',frame)));
    file=fullfile(directory,entry.file); info=dir(file);
    yes=isscalar(info) && info.bytes==entry.bytes && entry.rows==prod(entry.gridSize) && ...
        entry.rows>0 && strcmp(entry.sha256,pivlab_workflow_file_hash(file));
catch
end
end

function validate_dat(filename,frame,gridSize)
fid=fopen(filename,'r');
assert(fid~=-1,'workflow:TecplotWrite','无法打开刚导出的 DAT：%s',filename);
closer=onCleanup(@()fclose(fid)); %#ok<NASGU>
header=cell(1,6);
for k=1:6
    header{k}=fgetl(fid);
    assert(ischar(header{k}),'workflow:TecplotWrite','DAT 文件头不完整：%s',filename);
end
expected={'x','y','u','v','isNaN','vorticity','magnitude','divergence','Q_criterion',...
    'shear_rate','simple_strain','vector_direction','correlation_map','uncertainty_map'};
tokens=regexp(header{5},'"([^"]+)"','tokens');
names=cellfun(@(item)item{1},tokens,'UniformOutput',false);
assert(isequal(names,expected) && contains(header{2},sprintf('# FRAME: %d,',frame)),...
    'workflow:TecplotWrite','DAT 未包含全部 14 列或帧号不符：%s',filename);
zone=regexp(header{6},'ZONE I=(\d+), J=(\d+), K=1','tokens','once');
assert(~isempty(zone) && isequal([str2double(zone{2}) str2double(zone{1})],gridSize),...
    'workflow:TecplotWrite','DAT 网格尺寸不符：%s',filename);
format=repmat('%f',1,14);
columns=textscan(fid,format,'Delimiter',' ','MultipleDelimsAsOne',true,'CollectOutput',true,'ReturnOnError',false);
data=columns{1};
assert(isequal(size(data),[prod(gridSize) 14]) && all(isfinite(data(:,1:2)),'all') && ...
    all(ismember(data(:,5),[0 1])),'workflow:TecplotWrite','DAT 数据行或列不完整：%s',filename);
end
