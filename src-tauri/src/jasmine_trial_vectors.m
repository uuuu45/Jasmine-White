function jasmine_trial_vectors(request, frames, rawFrames, roirect, maskPositions)
assert(~isempty(which('piv.piv_FFTmulti')) && ~isempty(which('validate.filtervectors_all_parallel')), ...
    'JasmineWhite:PIVlabVersion', 'This PIVlab installation does not expose the FFT and validation functions.');
A = frames{1};
B = frames{2};
imageSize = size(A, [1 2]);
assert(isequal(imageSize, size(B,[1 2])), ...
    'JasmineWhite:FrameSize', 'Both frames must have the same dimensions.');
options = request.trial;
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
    'This FFT setup exceeds the preview memory budget. Increase the first step, reduce the window or select a smaller ROI.');
for index = 1:size(maskPositions,1)
    maskPositions{index,2} = double(maskPositions{index,2});
end
converted = mask.convert_masks_to_binary(imageSize, maskPositions);
paddedWindows = [windows, nan(1,4-numel(windows))];
[x,y,u,v,type,correlation,~,~,u2,v2] = piv.piv_FFTmulti( ...
    image1=A, image2=B, interrogationarea=windows(1), step=options.firstStep, ...
    passes=numel(windows), int2=paddedWindows(2), int3=paddedWindows(3), int4=paddedWindows(4), ...
    roi_inpt=roirect, mask_inpt=converted);

rawU = u;
rawV = v;
excluded = type == 0;
u(excluded) = NaN;
v(excluded) = NaN;
autoApplied = false;
velocityRegion = [];
if options.velocityAuto && size(x,1) > 1 && any(isfinite(u(:)) & isfinite(v(:)))
    [velocityRegion, figureCleanup] = nativeAutoRegion(x,y,u,v,type);
    autoApplied = ~isempty(velocityRegion);
end
if any(isfinite(u(:)) & isfinite(v(:)))
    [u,v] = validate.filtervectors_all_parallel(x,y,u,v,type, ...
        1,1,[],0,0,options.localMedian,options.medianThreshold,0,0,0,0,0, ...
        A,B,rawFrames{1},rawFrames{2},options.correlation,options.correlationThreshold,correlation,0,0,0, ...
        velocityRegion,u2,v2);
end
valid = isfinite(u) & isfinite(v) & ~excluded;
status = ones(size(type)) * 2;
status(valid) = 1;
status(excluded) = 0;
u(excluded) = NaN;
v(excluded) = NaN;
if options.interpolate && any(valid(:))
    u = misc.inpaint_nans(u,4);
    v = misc.inpaint_nans(v,4);
    status(~valid & ~excluded & isfinite(u) & isfinite(v)) = 3;
    u(excluded) = NaN;
    v(excluded) = NaN;
end
rawU(excluded) = NaN;
rawV(excluded) = NaN;

preview = im2uint8(A);
scale = min(1, 4096 / max(imageSize));
if scale < 1, preview = imresize(preview,scale); end
imwrite(preview, fullfile(request.destination, 'overlay.png'));
maskBoundaries = bwboundaries(converted);
maskOutlines = cellfun(@(boundary) boundary(:,[2 1]), maskBoundaries, 'UniformOutput', false);
% Row arrays retain their shape even for a single vector in JSON.
vectors = num2cell(double([x(:),y(:),u(:),v(:),rawU(:),rawV(:),status(:)]),2);
result = struct('vectors',{vectors}, 'width',imageSize(2), 'height',imageSize(1), ...
    'roi',roirect, 'masks',{maskOutlines}, 'autoApplied',autoApplied);
file = fopen(fullfile(request.destination, 'trial.json'), 'w');
assert(file >= 0, 'JasmineWhite:Output', 'Unable to write PIVlab results.');
closeFile = onCleanup(@() fclose(file));
fprintf(file, '%s', jsonencode(result));
end

function [region, cleanup] = nativeAutoRegion(x,y,u,v,type)
% Provide the state required by PIVlab's own Auto callback without opening its editor.
previous = get(0,'DefaultFigureVisible');
set(0,'DefaultFigureVisible','off');
main = figure('Visible','off');
cleanup = onCleanup(@() closeAutoFigures(main, previous));
setappdata(0,'hgui',main);
gui.put('pivlab_axis',axes('Parent',main));
gui.put('resultslist',{x;y;u;v;type});
gui.put('calu',1);
gui.put('calv',1);
gui.put('calxy',1);
gui.put('darkmode',false);
for tag = {'zoomon','panon','fileselector','meanofall','progress','overall','totaltime','messagetext','vel_limit_active'}
    uicontrol('Parent',main,'Style','checkbox','Tag',tag{1},'Visible','off');
end
set(findobj(main,'Tag','fileselector'),'Value',1);
button = uicontrol('Parent',main,'Style','pushbutton','Tag','vel_limit_auto','Visible','off');
validate.vel_limit_Callback(button,[],[]);
region = findobj('Tag','vel_limit_ROI_freehand');
if isempty(region) || isempty(gui.retr('velrect_freehand')), region = []; end
end

function closeAutoFigures(main, previous)
for region = reshape(findobj('Tag','vel_limit_ROI_freehand'),1,[])
    region.Tag = '';
end
delete(findall(0,'Type','figure','Tag','limit_figure'));
delete(main);
rmappdata(0,'hgui');
set(0,'DefaultFigureVisible',previous);
end
