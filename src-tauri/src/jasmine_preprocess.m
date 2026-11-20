function jasmine_preprocess
request = jsondecode(fileread('request.json'));
addpath(getenv('JASMINE_PIVLAB_ROOT'));
assert(~isempty(ver('images')) && license('test','image_toolbox'), ...
    'JasmineWhite:Toolbox', 'MATLAB Image Processing Toolbox is required.');
settings = load(fullfile(request.destination, 'pivlab_preprocessing.mat'), '-mat');
roirect = [];
image_size = [];
maskPositions = [];
if request.nativeGeometry
    geometry = load(fullfile(request.destination, 'roi_mask.mat'), '-mat', 'roirect', 'expected_image_size');
    roirect = geometry.roirect;
    image_size = geometry.expected_image_size;
    if isfield(request, 'trial')
        geometry = load(fullfile(request.destination, 'roi_mask.mat'), '-mat', 'masks_in_frame');
        if isfield(geometry, 'masks_in_frame') && ~isempty(geometry.masks_in_frame)
            maskPositions = geometry.masks_in_frame{1};
        end
    end
elseif request.hasRoi
    geometry = load(fullfile(request.destination, 'roi.mat'), '-mat', 'roirect', 'image_size');
    roirect = geometry.roirect;
    image_size = geometry.image_size;
end
files = request.files;
count = numel(files);
if settings.pairing_mode == 1
    count = 2 * floor(count / 2);
end
assert(count >= 2, 'JasmineWhite:Frames', 'PIVlab requires at least two images.');
background = {[], []};
if settings.background_mode ~= 0
    groups = 1 + (settings.pairing_mode == 1);
    for group = 1:groups
        indices = group:groups:count;
        fprintf('Background %d/%d: %d source frames.\n', group, groups, numel(indices));
        first = readFrame(files{indices(1)});
        aggregate = double(first);
        for position = 2:numel(indices)
            frame = double(readFrame(files{indices(position)}));
            if settings.background_mode == 1
                aggregate = aggregate + frame;
            else
                aggregate = min(aggregate, frame);
            end
            if mod(position, 100) == 0 || position == numel(indices)
                fprintf('Background %d/%d: %d/%d frames read.\n', group, groups, position, numel(indices));
                drawnow limitrate
            end
        end
        if settings.background_mode == 1
            aggregate = aggregate / numel(indices);
        end
        background{group} = cast(aggregate, 'like', first);
    end
    if groups == 1, background{2} = background{1}; end
end
trial = isfield(request, 'trial');
indices = 1:count;
if trial
    indices = request.firstFrame + [0 1];
    frames = cell(1,2);
    rawFrames = cell(1,2);
end
fprintf('PIVlab preprocessing: %d frames.\n', numel(indices));
for index = indices
    raw = import.imread_wrapper(files{index}, 1, []);
    if size(raw,3) > 3, raw = raw(:,:,1:3); end
    frame = luminance(raw);
    if trial, rawFrames{index - indices(1) + 1} = frame; end
    bg = background{1 + mod(index - 1, 2)};
    if ~isempty(bg)
        frame = max(frame - bg, 0);
    end
    if ~isempty(image_size)
        assert(isequal(size(frame, [1 2]), image_size), ...
            'JasmineWhite:ROI', 'ROI image size differs from source frame %d.',index);
    end
    limits = [0; 1];
    if settings.Autolimit
        limits = stretchlim(frame, [0.01 0.995]);
    end
    processed = preproc.PIVlab_preproc(in=frame, roirect=roirect, clahe=settings.clahe_enable, ...
        clahesize=settings.clahe_size, highp=settings.enable_highpass, highpsize=settings.highp_size, ...
        intenscap=0, wienerwurst=settings.wienerwurst, ...
        wienerwurstsize=settings.wienerwurstsize, minintens=limits(1), maxintens=limits(2));
    if trial
        frames{index - indices(1) + 1} = processed;
        continue
    end
    writeTiff(processed, fullfile(request.destination, sprintf('%08d.tif',index)));
    if mod(index, 50) == 0 || index == count
        fprintf('Preprocessed %d/%d frames.\n', index, count);
        drawnow limitrate
    end
end
if trial
    jasmine_trial_vectors(request, frames, rawFrames, roirect, maskPositions);
end
end

function frame = readFrame(path)
frame = import.imread_wrapper(path, 1, []);
frame = luminance(frame);
end

function frame = luminance(frame)
if size(frame,3) >= 3, frame = rgb2gray(frame(:,:,1:3)); end
end

function writeTiff(frame, path)
if ~isfloat(frame)
    imwrite(frame, path, 'Compression', 'lzw');
    return
end
out = Tiff(path, 'w');
cleanup = onCleanup(@() close(out));
tags = struct('ImageLength',size(frame,1), 'ImageWidth',size(frame,2), ...
    'Photometric',Tiff.Photometric.MinIsBlack, 'BitsPerSample',32 + 32*isa(frame,'double'), ...
    'SamplesPerPixel',1, 'SampleFormat',Tiff.SampleFormat.IEEEFP, ...
    'PlanarConfiguration',Tiff.PlanarConfiguration.Chunky, 'Compression',Tiff.Compression.LZW);
setTag(out, tags);
write(out, frame);
end