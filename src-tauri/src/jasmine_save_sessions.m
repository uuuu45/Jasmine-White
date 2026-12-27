function paused = jasmine_save_sessions(request,roi,maskPositions,imageSize,stride,background,targets,shouldPause)
% PIVlab_GUI closes any existing pool. Build every native shell in one visit,
% before starting the pool, and keep all unpublished files in the workspace.
paused = false;
sessionDir = fullfile(request.destination,'session');
outputDir = request.sessionOutput;
makeDirectory(sessionDir);
makeDirectory(outputDir);
needed = false(size(targets));
for k = 1:numel(targets)
    needed(k) = ~isfile(targets(k).path) && ~isfile(targets(k).template);
end
if ~any(needed), return; end

% Native startup writes its settings in the working directory.
guiDir = fullfile(request.destination,'session-ui');
makeDirectory(guiDir);
defaults = 'PIVlab_settings_default.mat';
[copied,message] = copyfile(fullfile(fileparts(which('PIVlab_GUI.m')),defaults),fullfile(guiDir,defaults),'f');
assert(copied,'JasmineWhite:Session','Unable to copy PIVlab defaults: %s',message);
assert(isempty(findall(groot,'Type','figure','Tag','hgui')), ...
    'JasmineWhite:Session','The Session writer requires a dedicated PIVlab instance.');
originalDirectory = pwd;
originalWarning = warning;
originalVisibility = get(groot,'DefaultFigureVisible');
closeGui = onCleanup(@() restoreEnvironment(originalDirectory,originalWarning,originalVisibility));
addpath(fileparts(mfilename('fullpath')));
cd(guiDir);
set(groot,'DefaultFigureVisible','off');
PIVlab_GUI(1);
figureHandle = getappdata(groot,'hgui');
set(figureHandle,'Visible','off','CloseRequestFcn',@(handle,~) delete(handle));
gui.put('batchModeActive',1);
if ~isempty(which('gui.apply_ui_mode')), gui.apply_ui_mode('advanced'); end

for k = find(needed(:))'
    paused = shouldPause();
    if paused, return; end
    target = targets(k);
    pairCount = target.pairEnd - target.pairStart + 1;
    starts = 1 + (target.pairStart-1:target.pairEnd-1)*stride;
    indices = reshape([starts;starts+1],[],1);
    paths = reshape(request.files(indices),[],1);
    sourceDirectory = fileparts(paths{1});
    labels = cell(size(paths));
    prefixes = {'A: ','B: '};
    for index = 1:numel(paths)
        [~,name,extension] = fileparts(paths{index});
        labels{index} = [prefixes{1 + mod(index-1,2)} name extension];
    end
    gui.put('filepath',paths);
    gui.put('filename',labels);
    gui.put('pathname',sourceDirectory);
    gui.put('sessionpath',outputDir);
    gui.put('homedir',sourceDirectory);
    gui.put('framenum',ones(numel(paths),1));
    gui.put('framepart',repmat([1 imageSize(1)],numel(paths),1));
    gui.put('size_of_the_image',imageSize);
    gui.put('expected_image_size',imageSize);
    gui.put('sequencer',0);
    gui.put('multitiff',0);
    gui.put('video_selection_done',0);
    gui.put('pcopanda_dbl_image',0);
    gui.put('stereomode',0);
    gui.put('cam_use_calibration',0);
    gui.put('cam_use_rectification',0);
    gui.put('calxy',1);
    gui.put('calu',1);
    gui.put('calv',1);
    gui.put('pointscali',[]);
    gui.put('displaywhat',1);
    gui.put('roirect',roi);
    gui.put('masks_in_frame',repmat({maskPositions},1,pairCount));
    gui.put('velrect',[]);
    gui.put('velrect_freehand',[]);
    gui.put('bg_img_A',background{1});
    gui.put('bg_img_B',background{2});
    gui.put('jasmine_calculation',request.analysis);
    engine = 'matlab-pivlab';
    if isfield(request,'prepared'), engine = 'python'; end
    gui.put('jasmine_preprocessing',struct('engine',engine,'settings',request.preprocessing));
    gui.sliderrange(1);

    handles = gui.gethand();
    set(handles.filenamebox,'String',labels);
    set(handles.remove_imgs,'Enable','on');
    configureControls(handles,request.preprocessing,request.analysis);
    gui.toolsavailable(0);
    gui.toolsavailable(1);
    filtered = target.filtered;
    options = request.analysis;
    set(handles.loc_median,'Value',double(filtered && options.localMedian));
    set(handles.interpol_missing,'Value',double(filtered && options.interpolate));
    set(handles.interpol_missing2,'Value',double(filtered && options.interpolate));
    set(handles.do_corr2_filter,'Value',double(filtered && options.correlation));
    gui.put('jasmine_stage',1 + filtered);
    gui.put('resultslist',cell(15,pairCount));
    pending = [target.template '.building.mat'];
    discardTemplate = onCleanup(@() discardFile(pending));
    export.save_session_Callback(1,pending);
    sessionpath = outputDir;
    [~,name,ext] = fileparts(target.path);
    FileName = [name ext];
    PathName = outputDir;
    save(pending,'sessionpath','FileName','PathName','-append');
    publishFile(pending,target.template);
    clear discardTemplate
end
end

function configureControls(h,settings,options)
set(h.clahe_enable,'Value',double(settings.clahe));
set(h.clahe_size,'String',num2str(settings.claheSize));
set(h.Autolimit,'Value',double(settings.autoContrast));
set(h.minintens,'String','0');
set(h.maxintens,'String','1');
set(h.enable_highpass,'Value',double(settings.highpass));
set(h.highp_size,'String',num2str(settings.highpassSize));
set(h.wienerwurst,'Value',double(settings.wiener));
set(h.wienerwurstsize,'String',num2str(settings.wienerSize));
set(h.enable_intenscap,'Value',0);
backgroundModes = {'off','mean','minimum'};
set(h.bg_subtract,'Value',find(strcmp(backgroundModes,settings.background),1));

set(h.algorithm_selection,'Value',1);
windows = options.windows(:)';
set(h.intarea,'String',num2str(windows(1)));
set(h.step,'String',num2str(options.firstStep));
passControls = [h.checkbox26 h.checkbox27 h.checkbox28];
windowControls = [h.edit50 h.edit51 h.edit52];
stepControls = [h.text126 h.text127 h.text128];
padded = [windows repmat(windows(end),1,4-numel(windows))];
for pass = 2:4
    set(passControls(pass-1),'Value',double(pass <= numel(windows)));
    set(windowControls(pass-1),'String',num2str(padded(pass)));
    set(stepControls(pass-1),'String',num2str(padded(pass)/2));
end
set(h.subpix,'Value',1);
set(h.CorrQuality,'Value',1);
set(h.mask_auto_box,'Value',0);
set(h.repeat_last,'Value',0);
set(h.edit52x,'String','0.025');
if isfield(h,'checkbox_uncertainty'), set(h.checkbox_uncertainty,'Value',0); end

set(h.stdev_check,'Value',0);
set(h.loc_med_thresh,'String',num2str(options.medianThreshold,16));
set(h.corr_filter_thresh,'String',num2str(options.correlationThreshold,16));
set(h.do_bright_filter,'Value',0);
set(h.do_contrast_filter,'Value',0);
set(h.notch_filter,'Value',0);
set(h.calib_usecalibration,'Value',0);
set(h.calib_userectification,'Value',0);
set(h.stereocheckbox,'Value',0);
set(h.x_axis_direction,'Value',1);
set(h.y_axis_direction,'Value',1);
set(h.realdist,'String','1');
set(h.time_inp,'String','0');
set(h.subtr_u,'String','0');
set(h.subtr_v,'String','0');
if isfield(h,'smooth_mode'), set(h.smooth_mode,'Value',1); end
end

function makeDirectory(path)
if isfolder(path), return; end
[made,message] = mkdir(path);
assert(made,'JasmineWhite:Session','Unable to create %s: %s',path,message);
end

function discardFile(path)
if isfile(path), delete(path); end
end

function publishFile(source,destination)
[moved,message] = movefile(source,destination);
assert(moved,'JasmineWhite:Session','Unable to publish %s: %s',destination,message);
end

function restoreEnvironment(directory,warningState,visibility)
main = getappdata(groot,'hgui');
if isgraphics(main), delete(main); end
if isappdata(groot,'hgui'), rmappdata(groot,'hgui'); end
set(groot,'DefaultFigureVisible',visibility);
cd(directory);
warning(warningState);
end
