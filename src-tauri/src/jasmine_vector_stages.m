function stages = jasmine_vector_stages()
assert(~isempty(which('piv.piv_FFTmulti')) && ~isempty(which('validate.filtervectors_all_parallel')), ...
    'JasmineWhite:PIVlabVersion', 'This PIVlab installation does not expose the FFT and validation functions.');
stages = struct('fft',@fftPair,'validation',@startValidation,'autoPositions',@batchAutoPositions);
end

function [x,y,rawU,rawV,type,u2,v2,correlation,uncertainty] = fftPair(A,B,roirect,converted,options)
imageSize = size(A, [1 2]);
assert(isequal(imageSize, size(B,[1 2])), ...
    'JasmineWhite:FrameSize', 'Both frames must have the same dimensions.');
windows = options.windows(:)';
roiSize = imageSize;
if ~isempty(roirect), roiSize = roirect([4 3]) + 1; end
assert(all(roiSize >= windows(1)), 'JasmineWhite:Window', ...
    'The first FFT window (%d px) is larger than the image or ROI.', windows(1));
steps = [options.firstStep, windows(2:end) / 2];
bytes = 4 * windows.^2 .* prod(floor(max(0, (roiSize(:) - windows) ./ steps)) + 1, 1);
limit = 768 * 1024^2;
if ispc
    [~, system] = memory;
    limit = min(limit, floor(system.PhysicalMemory.Available / 4));
end
assert(max(bytes) <= limit, 'JasmineWhite:TrialMemory', ...
    'This FFT setup exceeds the memory budget. Increase the first step, reduce the window or select a smaller ROI.');
paddedWindows = [windows, nan(1,4-numel(windows))];
fft = cell(1,10 + (nargout('piv.piv_FFTmulti') >= 11));
[fft{:}] = piv.piv_FFTmulti( ...
    image1=A, image2=B, interrogationarea=windows(1), step=options.firstStep, ...
    passes=numel(windows), int2=paddedWindows(2), int3=paddedWindows(3), int4=paddedWindows(4), ...
    roi_inpt=roirect, mask_inpt=converted);
[x,y,rawU,rawV,type,correlation,~,~,u2,v2] = fft{1:10};
uncertainty = [];
if numel(fft) == 11, uncertainty = fft{11}; end
rawU(type == 0) = NaN;
rawV(type == 0) = NaN;
end

function [applyValidation,autoApplied,figureCleanup] = startValidation(x,y,rawU,rawV,type,u2,v2,correlation,options,autoPositions)
excluded = type == 0;
autoApplied = false;
velocityRegion = [];
figureCleanup = [];
hasVectors = any(isfinite(rawU(:)) & isfinite(rawV(:)));
if nargin >= 10
    if ~isempty(autoPositions)
        previous = get(0,'DefaultFigureVisible');
        set(0,'DefaultFigureVisible','off');
        axesFigure = figure('Visible','off');
        figureCleanup = onCleanup(@() closeTemporaryFigure(axesFigure,previous));
        velocityRegion = images.roi.Freehand(axes('Parent',axesFigure),'Position',autoPositions);
        autoApplied = true;
    end
elseif options.velocityAuto && size(x,1) > 1 && hasVectors
    [velocityRegion,figureCleanup] = nativeAutoRegion(x,y,rawU,rawV,type);
    autoApplied = ~isempty(velocityRegion);
end
applyValidation = @filterField;

    function [filteredU,filteredV,state,filteredTypes,derivativeU,derivativeV] = filterField(useCorrelation)
        filteredU = rawU;
        filteredV = rawV;
        filteredTypes = type;
        if hasVectors
            % Brightness and contrast filters are off, so no prepared or raw images are needed here.
            [filteredU,filteredV,filteredTypes] = validate.filtervectors_all_parallel(x,y,filteredU,filteredV,type, ...
                1,1,[],0,0,options.localMedian,options.medianThreshold,0,0,0,0,0, ...
                [],[],[],[],useCorrelation,options.correlationThreshold,correlation,0,0,0, ...
                velocityRegion,u2,v2);
        end
        valid = isfinite(filteredU) & isfinite(filteredV) & ~excluded;
        state = ones(size(type)) * 2;
        state(valid) = 1;
        state(excluded) = 0;
        if options.interpolate && any(valid(:))
            filteredU = misc.inpaint_nans(filteredU,4);
            filteredV = misc.inpaint_nans(filteredV,4);
            state(~valid & ~excluded & isfinite(filteredU) & isfinite(filteredV)) = 3;
        end
        derivativeU = filteredU;
        derivativeV = filteredV;
        missing = state == 0 | state == 2;
        filteredU(missing) = NaN;
        filteredV(missing) = NaN;
    end
end

function positions = batchAutoPositions(results)
[region,cleanup] = nativeAutoRegion(results{1,1},results{2,1}, ...
    results{3,1},results{4,1},[],results); %#ok<NASGU>
positions = [];
if ~isempty(region), positions = region.Position; end
end

function closeTemporaryFigure(handle,previous)
delete(handle);
set(0,'DefaultFigureVisible',previous);
end

function [region,cleanup] = nativeAutoRegion(x,y,u,v,type,results)
% Provide the state required by PIVlab's own Auto callback without opening its editor.
previous = get(0,'DefaultFigureVisible');
set(0,'DefaultFigureVisible','off');
main = figure('Visible','off');
cleanup = onCleanup(@() closeAutoFigures(main,previous));
setappdata(0,'hgui',main);
gui.put('pivlab_axis',axes('Parent',main));
if nargin < 6, results = {x;y;u;v;type}; end
gui.put('resultslist',results);
gui.put('calu',1);
gui.put('calv',1);
gui.put('calxy',1);
gui.put('darkmode',false);
for tag = {'zoomon','panon','fileselector','meanofall','progress','overall','totaltime','messagetext','vel_limit_active'}
    uicontrol('Parent',main,'Style','checkbox','Tag',tag{1},'Visible','off');
end
set(findobj(main,'Tag','fileselector'),'Value',1);
set(findobj(main,'Tag','meanofall'),'Value',double(nargin >= 6));
button = uicontrol('Parent',main,'Style','pushbutton','Tag','vel_limit_auto','Visible','off');
validate.vel_limit_Callback(button,[],[]);
region = findobj('Tag','vel_limit_ROI_freehand');
if isempty(region) || isempty(gui.retr('velrect_freehand')), region = []; end
end

function closeAutoFigures(main,previous)
for region = reshape(findobj('Tag','vel_limit_ROI_freehand'),1,[])
    region.Tag = '';
end
delete(findall(0,'Type','figure','Tag','limit_figure'));
delete(main);
rmappdata(0,'hgui');
set(0,'DefaultFigureVisible',previous);
end
