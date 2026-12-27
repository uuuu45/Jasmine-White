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
        % inROI only needs the polygon. Reuse one unparented ROI per worker.
        velocityRegion = workerRegion(autoPositions);
        autoApplied = true;
    end
elseif options.velocityAuto && size(x,1) > 1 && hasVectors
    [velocityRegion,figureCleanup] = nativeAutoRegion(x,y,rawU,rawV,type,autoScale(options));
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
        if nargout > 4
            derivativeU = filteredU;
            derivativeV = filteredV;
        end
        missing = state == 0 | state == 2;
        filteredU(missing) = NaN;
        filteredV(missing) = NaN;
    end
end

function [positions,paused] = batchAutoPositions(directory,points,pairs,bounds,shouldPause,scale)
% Two passes over raw velocities, never a series-sized resultslist. The first
% pass (FFT) already supplied the global extrema and number of valid points.
if nargin < 6 || isempty(scale), scale = 1.0; end
positions = [];
paused = false;
if bounds(5) == 0 || bounds(1) == bounds(2) || bounds(3) == bounds(4), return; end
n = min(30000000,max(625,bounds(5)));
rawSize = ceil(sqrt(n))+30;
gridSize = min(1024,rawSize);
sigma = ceil(sqrt(n)/25);
if rawSize > gridSize, sigma = max(2,round(sigma*gridSize/rawSize)); end
occupied = false(gridSize);
for pair = 1:pairs
    paused = shouldPause();
    if paused, return; end
    path = fullfile(directory,sprintf('fft-%08d.bin',pair));
    file = fopen(path,'r','ieee-le');
    assert(file >= 0,'JasmineWhite:Checkpoint','Missing FFT pair file: %s',path);
    closeFile = onCleanup(@() fclose(file));
    for offset = 0:65536:points-1
        count = min(65536,points-offset);
        if offset > 0, fseek(file,offset*4,'bof'); end
        u = fread(file,count,'single=>double');
        fseek(file,(points+offset)*4,'bof');
        v = fread(file,count,'single=>double');
        assert(numel(u) == count && numel(v) == count,'JasmineWhite:Checkpoint','Truncated FFT data: %s',path);
        valid = isfinite(u) & isfinite(v);
        if ~any(valid), continue; end
        if rawSize <= gridSize
            bx = round(rescale(u(valid),1,gridSize,'InputMin',bounds(1),'InputMax',bounds(2)));
            by = round(rescale(v(valid),1,gridSize,'InputMin',bounds(3),'InputMax',bounds(4)));
        else
            bx = round(1+(u(valid)-bounds(1))*((gridSize-1)/(bounds(2)-bounds(1))));
            by = round(1+(v(valid)-bounds(3))*((gridSize-1)/(bounds(4)-bounds(3))));
        end
        occupied(by+(bx-1)*gridSize) = true;
    end
    clear closeFile
end
clear u v bx by valid
se = strel('disk',2);
occupied = imopen(imclose(occupied,se),se);
if rawSize <= gridSize
    occupied = imgaussfilt(double(occupied),sigma) > 0.333;
else
    % Separable Gaussian, default replicated edges and 2-sigma radius. Tile
    % the two axes to avoid a full double grid and frequency-domain scratch.
    radius = ceil(2*sigma);
    kernel = fspecial('gaussian',[1 2*radius+1],sigma);
    work = zeros(gridSize,'single');
    for i = 1:64:gridSize
        rows = i:min(i+63,gridSize);
        work(rows,:) = imfilter(single(occupied(rows,:)),kernel,'replicate');
    end
    for i = 1:64:gridSize
        cols = i:min(i+63,gridSize);
        occupied(:,cols) = imfilter(work(:,cols),kernel','replicate') > 0.333;
    end
    clear work
end
edges = bwboundaries(occupied);
if isempty(edges), return; end
[~,longest] = max(cellfun(@numel,edges));
edge = edges{longest};
step = max(1,round(size(edge,1)/20));
xy = (edge(1:step:end,[2 1])-1)/(gridSize-1) .* (bounds([2 4])-bounds([1 3])) + bounds([1 3]);
if ~isequal(xy(1,:),xy(end,:)), xy(end+1,:) = xy(1,:); end
[arc,keep] = unique([0; cumsum(sqrt(sum(diff(xy).^2,2)))]);
if numel(arc) < 3, return; end
smooth = pchip(arc,xy(keep,:)',linspace(0,arc(end),300))';
region = images.roi.Freehand('Position',smooth);
reduce(region);
positions = expandAutoPositions(region.Position, scale);
end

function scale = autoScale(options)
scale = 1.0;
if isfield(options,'velocityAutoScale') && isnumeric(options.velocityAutoScale) && isscalar(options.velocityAutoScale) ...
        && isfinite(options.velocityAutoScale)
    scale = min(2.0, max(1.0, double(options.velocityAutoScale)));
end
end

function positions = expandAutoPositions(positions, scale)
if isempty(positions) || size(positions,1) < 3, return; end
positions = double(positions);
if scale > 1.0 + 1e-9
    uMin = min(positions(:,1)); uMax = max(positions(:,1));
    vMin = min(positions(:,2)); vMax = max(positions(:,2));
    a = (uMax - uMin) / 2;
    b = (vMax - vMin) / 2;
    if a > 1e-9 && b > 1e-9
        nu = (positions(:,1) - uMin) / a - 1;
        nv = (positions(:,2) - vMin) / b - 1;
        warnState = warning('off','MATLAB:polyshape:repairedBySimplify');
        restoreWarn = onCleanup(@() warning(warnState)); %#ok<NASGU>
        ps = polyshape(nu, nv);
        if ps.NumRegions > 0
            buffered = rmholes(polybuffer(ps, scale - 1, 'JointType', 'round'));
            if buffered.NumRegions > 0
                bestIdx = 1;
                if buffered.NumRegions > 1
                    bestArea = -1;
                    for r = 1:buffered.NumRegions
                        [rx, ry] = boundary(buffered, r);
                        ar = polyarea(rx, ry);
                        if ar > bestArea
                            bestArea = ar;
                            bestIdx = r;
                        end
                    end
                end
                [bx, by] = boundary(buffered, bestIdx);
                expanded = [(bx + 1) * a + uMin, (by + 1) * b + vMin];
                expanded = expanded(all(isfinite(expanded), 2), :);
                if size(expanded, 1) >= 3
                    if ~isequal(expanded(1,:), expanded(end,:))
                        expanded(end+1,:) = expanded(1,:);
                    end
                    region = images.roi.Freehand('Position', expanded);
                    reduce(region);
                    positions = region.Position;
                end
            end
        end
    end
end
positions = ensureNonZeroStart(positions);
end

function positions = ensureNonZeroStart(positions)
% PIVlab load_session_Callback skips velrect_freehand if vertex 1 has u==0 or v==0.
if size(positions,1) < 3, return; end
if positions(1,1) ~= 0 && positions(1,2) ~= 0, return; end
closed = isequal(positions(1,:), positions(end,:));
verts = positions;
if closed, verts = positions(1:end-1,:); end
idx = find(verts(:,1) ~= 0 & verts(:,2) ~= 0, 1);
if isempty(idx), return; end
verts = [verts(idx:end,:); verts(1:idx-1,:)];
if closed, verts(end+1,:) = verts(1,:); end
positions = verts;
end

function region = workerRegion(positions)
persistent cached
if isempty(cached) || ~isvalid(cached) || ~isequal(cached.Position,positions)
    cached = images.roi.Freehand('Position',positions);
end
region = cached;
end

function [region,cleanup] = nativeAutoRegion(x,y,u,v,type,scale,results)
% Provide the state required by PIVlab's own Auto callback without opening its editor.
if nargin < 6 || isempty(scale), scale = 1.0; end
previous = get(0,'DefaultFigureVisible');
set(0,'DefaultFigureVisible','off');
main = figure('Visible','off');
closeTemp = onCleanup(@() closeAutoFigures(main,previous));
setappdata(0,'hgui',main);
gui.put('pivlab_axis',axes('Parent',main));
if nargin < 7, results = {x;y;u;v;type}; end
gui.put('resultslist',results);
gui.put('calu',1);
gui.put('calv',1);
gui.put('calxy',1);
gui.put('darkmode',false);
for tag = {'zoomon','panon','fileselector','meanofall','progress','overall','totaltime','messagetext','vel_limit_active'}
    uicontrol('Parent',main,'Style','checkbox','Tag',tag{1},'Visible','off');
end
set(findobj(main,'Tag','fileselector'),'Value',1);
set(findobj(main,'Tag','meanofall'),'Value',double(nargin >= 7));
button = uicontrol('Parent',main,'Style','pushbutton','Tag','vel_limit_auto','Visible','off');
validate.vel_limit_Callback(button,[],[]);
rawRegion = findobj('Tag','vel_limit_ROI_freehand');
rawPositions = [];
if ~isempty(rawRegion) && ~isempty(gui.retr('velrect_freehand'))
    rawPositions = rawRegion(1).Position;
end
clear closeTemp
region = [];
cleanup = [];
if ~isempty(rawPositions)
    expanded = expandAutoPositions(rawPositions, scale);
    if ~isempty(expanded) && size(expanded, 1) >= 3
        region = images.roi.Freehand('Position', expanded);
    end
end
end

function closeAutoFigures(main,previous)
for region = reshape(findobj('Tag','vel_limit_ROI_freehand'),1,[])
    if isvalid(region), region.Tag = ''; end
end
delete(findall(0,'Type','figure','Tag','limit_figure'));
if isgraphics(main), delete(main); end
if isappdata(0,'hgui'), rmappdata(0,'hgui'); end
set(0,'DefaultFigureVisible',previous);
end
