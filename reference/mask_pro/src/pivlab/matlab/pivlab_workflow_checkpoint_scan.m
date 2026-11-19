function recovery=pivlab_workflow_checkpoint_scan(directory,prepared)
% Cumulative sessions: select the latest usable stage, never a progress counter.
recovery=struct('stage',0,'file','','metadata',struct([]),'warnings',{{}});
if ~isfolder(directory), return; end
cfg=prepared.config;
plan=pivlab_workflow_stage_plan(cfg);
for number=fliplr(plan.ids)
    position=find(plan.ids==number,1);
    files=dir(fullfile(directory,sprintf('%02d_*_session.mat',position)));
    [~,order]=sort([files.datenum],'descend'); files=files(order);
    for candidate=1:numel(files)
        filename=fullfile(files(candidate).folder,files(candidate).name);
        try
            data=load(filename,'workflow_config','workflow_stage','filepath','sequencer','roirect',...
                'masks_in_frame','resultslist','pass2','pass3','pass4','intarea','pass2val','pass3val',...
                'pass4val','do_corr2_filter','corr_filter_thresh','velrect_freehand');
            assert(isfield(data,'workflow_config') && isfield(data,'workflow_stage') && ...
                data.workflow_stage.number==number,'workflow:Checkpoint','Missing stage metadata.');
            if ~isfield(data.workflow_config,'roiMaskSession'), data.workflow_config.roiMaskSession=''; end
            fields=setdiff(fieldnames(pivlab_workflow_config()),{'maxImages','selectedImages','outputRoot','showPivlab'});
            for k=1:numel(fields)
                assert(isfield(data.workflow_config,fields{k}) && isequaln(data.workflow_config.(fields{k}),cfg.(fields{k})),...
                    'workflow:RecoveryConfig','项目参数与已有 Session 不一致：%s。请另建项目。',fields{k});
            end
            assert(data.sequencer==0 && isequal(data.filepath(1:2:end),prepared.imagePaths(1:end-1)) && ...
                isequal(data.filepath(2:2:end),prepared.imagePaths(2:end)),...
                'workflow:RecoveryConfig','项目图片清单与已有 Session 不一致。');
            if number>=2
                assert(isequal(data.roirect,prepared.roiRect),'workflow:Checkpoint','ROI is inconsistent.');
            end
            if number>=3
                assert(iscell(data.masks_in_frame) && numel(data.masks_in_frame)==prepared.pairCount,...
                    'workflow:Checkpoint','Incomplete mask coverage.');
                for frame=1:prepared.pairCount
                    actual=data.masks_in_frame{frame}; expected=prepared.maskPositions;
                    assert((isempty(actual) && isempty(expected)) || isequal(actual,expected),...
                        'workflow:Checkpoint','Mask contents are inconsistent.');
                end
            end
            if number>=4
                actual=[str2double(data.intarea) str2double(data.pass2val) str2double(data.pass3val) str2double(data.pass4val)];
                passes=1+double(data.pass2)+double(data.pass3)+double(data.pass4);
                assert(passes==numel(cfg.passWindows) && isequal(actual(1:passes),cfg.passWindows),...
                    'workflow:Checkpoint','FFT settings are inconsistent.');
            end
            if number>=5
                results=data.resultslist;
                assert(iscell(results) && size(results,2)==prepared.pairCount && size(results,1)>=12,...
                    'workflow:Checkpoint','Incomplete velocity results.');
                rows=[1:5 12]; if number>=6, rows=[rows 7:9]; end
                for frame=1:prepared.pairCount
                    sz=size(results{1,frame});
                    for row=rows
                        assert(~isempty(results{row,frame}) && isequal(size(results{row,frame}),sz),...
                            'workflow:Checkpoint','Incomplete velocity arrays.');
                    end
                    assert(any(isfinite(results{3,frame}(:)) & isfinite(results{4,frame}(:))),...
                        'workflow:Checkpoint','No finite velocity values.');
                end
            end
            if number>=6 && cfg.velocityAuto
                assert(size(data.velrect_freehand,1)>=3 && all(isfinite(data.velrect_freehand(:))),...
                    'workflow:Checkpoint','Auto boundary is incomplete.');
            end
            if number>=7
                assert(data.do_corr2_filter==double(cfg.imageCorrelation) && str2double(data.corr_filter_thresh)==cfg.correlationThreshold,...
                    'workflow:Checkpoint','Image validation settings are inconsistent.');
            end
            if number==8
                exported=load(filename,'workflow_tecplot','export_vort_tec');
                data.workflow_tecplot=exported.workflow_tecplot; data.export_vort_tec=exported.export_vort_tec;
                assert(isfield(data,'workflow_tecplot') && data.export_vort_tec==1 && ...
                    data.workflow_tecplot.pairCount==prepared.pairCount,'workflow:Checkpoint','Tecplot receipt is missing.');
                pivlab_workflow_tecplot('verify',data.workflow_tecplot);
            end
            recovery.stage=number; recovery.file=filename; recovery.metadata=data.workflow_stage; return;
        catch err
            if strcmp(err.identifier,'workflow:RecoveryConfig'), rethrow(err); end
            recovery.warnings{end+1}=sprintf('忽略不完整 Session：%s (%s)',filename,err.message);
        end
    end
end
end
