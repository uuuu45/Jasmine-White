function test_pivlab_tecplot_cache()
root=tempname;
mkdir(root);
startDir=pwd;
cleanup=onCleanup(@()clean_test(root,startDir)); %#ok<NASGU>
repo=fileparts(fileparts(mfilename('fullpath')));
addpath(fullfile(repo,'src','pivlab','matlab'));
cfg=pivlab_workflow_config();
addpath(cfg.pivlabDir);
cd(root);
PIVlab_GUI(1);
set(getappdata(0,'hgui'),'Visible','off');
gui.switchui('multip20');
handles=gui.gethand();
set(handles.interpol_missing,'Value',0);
set(handles.export_vort_tec,'Value',1);
set(handles.smooth_mode,'Value',1);
set(handles.ascii_all,'String','Please wait...');
gui.put('alreadydisplayed',1);
[x,y]=meshgrid(1:5,1:4);
pairCount=5;
fields=cell(15,pairCount);
for frame=1:pairCount
    fields(:,frame)={x;y;double(frame*y);double(-frame*x);ones(size(x));[];[];[];[];[];[];...
        0.75*ones(size(x));[];[];0.125*ones(size(x))};
end
gui.put('resultslist',fields);
gui.put('size_of_the_image',[20 20]);
gui.put('filename',arrayfun(@(frame)sprintf('image_%02d.tif',frame),1:2*pairCount,'UniformOutput',false));
expected=cell(1,pairCount);
for frame=1:pairCount
    name=sprintf('reference_%d.dat',frame);
    export.file_save(frame,name,root,4);
    expected{frame}=fileread(fullfile(root,name));
end
imageDir=fullfile(root,'00_raw'); mkdir(imageDir);
outputRoot=fullfile(root,'01_pivlab'); logDir=fullfile(outputRoot,'workflow_logs'); mkdir(logDir);
source=fullfile(root,'source.mat'); save(source,'fields');
prepared=struct('pairCount',pairCount,'config',struct('imageDir',imageDir,'outputRoot',outputRoot));
pause=false;
try
    pivlab_workflow_tecplot('export',prepared,logDir,source,@progress,@should_pause);
    error('test:MissingPause','Expected the export to pause after committing two frames.');
catch err
    if ~strcmp(err.identifier,'workflow:Paused'), rethrow(err); end
end
partial=pivlab_workflow_load_state(fullfile(logDir,'tecplot_export.mat'),'receipt');
assert(isequal([partial.frames.frame],[1 2 0 0 0]),'Unexpected pause point.');
receipt=pivlab_workflow_tecplot('export',prepared,logDir,source,@progress,[]);
delete(fullfile(receipt.outputDir,'PIVlab_0004.dat'));
receipt=pivlab_workflow_tecplot('export',prepared,logDir,source,@progress,[]);
for frame=1:pairCount
    actual=fileread(fullfile(receipt.outputDir,sprintf('PIVlab_%04d.dat',frame)));
    assert(strcmp(expected{frame},actual),'Frame %d changed from native PIVlab output.',frame);
end

    function progress(message)
        cached=gui.retr('derived');
        assert(isempty(cached) || (iscell(cached) && all(cellfun(@isempty,cached),'all')),...
            'test:RetainedDerivatives','Derivatives still occupy memory after a committed frame.');
        pause=contains(message,'Tecplot 2/5');
    end

    function yes=should_pause()
        yes=pause;
    end
end

function clean_test(root,startDir)
handle=getappdata(0,'hgui');
if isgraphics(handle), delete(handle); end
cd(startDir);
rmdir(root,'s');
end
