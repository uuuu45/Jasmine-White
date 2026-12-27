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
    if isfield(request, 'trial') || isfield(request, 'analysis')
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
batch = isfield(request, 'analysis');
trial = isfield(request, 'trial');
prepareOnly = isfield(request, 'prepareImages');
preview = isfield(request, 'previewImages');
prepared = isfield(request, 'prepared');
reusePrepared = isfield(request, 'reusePrepared');
savePreparedImages = isfield(request, 'savePreparedImages') && request.savePreparedImages;
checkpoint = (batch || prepareOnly) && isfield(request,'checkpoint') && request.checkpoint;
pauseFile = '';
if (prepareOnly || checkpoint) && isfield(request,'pauseFile'), pauseFile = request.pauseFile; end
started = tic;
progressFile = fullfile(request.destination, 'progress.ndjson');
report = batch || prepareOnly || preview;
analysisPairing = settings.pairing_mode;
if batch && isfield(request,'tecplotPreview') && request.tecplotPreview
    % The preview request lists A/B explicitly for each sampled instant.
    analysisPairing = 1;
end
count = numel(files);
if settings.pairing_mode == 1
    count = 2 * floor(count / 2);
end
assert(count >= 2, 'JasmineWhite:Frames', 'PIVlab requires at least two images.');
background = {[], []};
progressAt = -inf;
if reusePrepared
    if settings.background_mode ~= 0
        background{1} = jasmine_read_piv_pixels(fullfile(request.reusePrepared,'background-0.pixels'));
        background{2} = jasmine_read_piv_pixels(fullfile(request.reusePrepared,sprintf('background-%d.pixels',settings.pairing_mode)));
    end
    emit('background',0,count,true);
elseif settings.background_mode ~= 0 && ~prepared
    if prepareBackground(), return; end
elseif batch && prepared && settings.background_mode ~= 0
    background{1} = jasmine_read_piv_pixels(fullfile(request.prepared,'background-0.pixels'));
    background{2} = jasmine_read_piv_pixels(fullfile(request.prepared,sprintf('background-%d.pixels',settings.pairing_mode)));
elseif (batch || prepareOnly) && ~prepared
    emit('background', 0, count, true);
end
if batch || trial
    for maskIndex = size(maskPositions,1):-1:1
        bounds = double(maskPositions{maskIndex,2});
        if strcmp(maskPositions{maskIndex,1},'ROI_object_rectangle') && numel(bounds) >= 4 && any(bounds(3:4) <= 0)
            maskPositions(maskIndex,:) = [];
        else
            maskPositions{maskIndex,2} = bounds;
        end
    end
end
if preview
    frameCount = min(request.previewImages,numel(files));
    emit('frames',0,frameCount);
    for previewIndex = 1:frameCount
        [processed,raw] = prepareFrame(previewIndex);
        writePreview(raw,'raw',previewIndex);
        writePreview(processed,'processed',previewIndex);
        if toc(started) - progressAt >= 0.3 || previewIndex == frameCount
            emit('frames',previewIndex,frameCount);
            progressAt = toc(started);
        end
    end
elseif prepareOnly
    if prepareSelected(request.destination,request.firstFrame,request.prepareImages), return; end
elseif batch
    assert(request.analysisImages <= count, 'JasmineWhite:Frames', 'The selected image count exceeds the available paired frames.');
    assert(analysisPairing ~= 1 || mod(request.analysisImages,2) == 0, ...
        'JasmineWhite:Frames','Pairwise analysis requires an even number of images.');
    if prepared
        preparedDirectory = request.prepared;
    elseif reusePrepared
        preparedDirectory = request.reusePrepared;
        emit('preprocess',request.analysisImages,request.analysisImages,true);
    elseif isfield(request,'streamPreprocess') && request.streamPreprocess
        preparedDirectory = '';
        emit('preprocess',0,request.analysisImages,true);
    else
        preparedDirectory = fullfile(request.destination,'prepared-matlab');
        if ~isfolder(preparedDirectory)
            [made,message] = mkdir(preparedDirectory);
            assert(made,'JasmineWhite:Output','Unable to stage prepared frames: %s',message);
        end
        if prepareSelected(preparedDirectory,1,request.analysisImages), return; end
    end
    jasmine_batch_vectors(request, analysisPairing, request.analysisImages, roirect, ...
        maskPositions, preparedDirectory, image_size, @emit, started, @pauseRequested, @publishPause, background, settings);
elseif trial
    [A, rawA] = prepareFrame(request.firstFrame);
    [B, rawB] = prepareFrame(request.firstFrame + 1);
    converted = mask.convert_masks_to_binary(size(A), maskPositions);
    [x,y,u,v,rawU,rawV,status,autoApplied] = jasmine_vector_field(A,B,{rawA,rawB},roirect,converted,request.trial);
    jasmine_trial_vectors(request.destination,A,converted,roirect,x,y,u,v,rawU,rawV,status,autoApplied);
else
    fprintf('PIVlab preprocessing: %d frames.\n', count);
    for exportIndex = 1:count
        processed = prepareFrame(exportIndex);
        writeTiff(processed, fullfile(request.destination, sprintf('%08d.tif',exportIndex)));
        if mod(exportIndex, 50) == 0 || exportIndex == count
            fprintf('Preprocessed %d/%d frames.\n', exportIndex, count);
            drawnow limitrate
        end
    end
end

function paused = prepareSelected(directory,firstFrame,frameCount)
    assert(firstFrame >= 1 && firstFrame+frameCount-1 <= numel(files), ...
        'JasmineWhite:Frames', 'The requested frames are outside the source sequence.');
    imageDirectory = fullfile(directory,'frames');
    if savePreparedImages && ~isfolder(imageDirectory)
        [made,message] = mkdir(imageDirectory);
        assert(made,'JasmineWhite:Output','Unable to stage prepared images: %s',message);
    end
    completed = 0;
    if checkpoint
        while completed < frameCount && isCompletePrepared(directory,firstFrame+completed) ...
                && (~savePreparedImages || isfile(fullfile(imageDirectory,sprintf('%08d.png',firstFrame+completed))))
            completed = completed + 1;
        end
    end
    emit('preprocess',completed,frameCount);
    paused = pauseRequested();
    if paused
        publishPause('preprocess',completed,frameCount);
        return
    end
    for position = completed+1:frameCount
        index = firstFrame + position - 1;
        imagePath = fullfile(imageDirectory,sprintf('%08d.png',index));
        if ~checkpoint || ~isCompletePrepared(directory,index)
            frame = prepareFrame(index);
            writePrepared(frame,directory,index);
            if savePreparedImages, writePreparedImage(frame,imagePath); end
        elseif savePreparedImages && ~isfile(imagePath)
            frame = jasmine_read_piv_pixels(fullfile(directory,sprintf('%08d.pixels',index)));
            writePreparedImage(frame,imagePath);
        end
        paused = pauseRequested();
        if paused || toc(started) - progressAt >= 0.3 || position == frameCount
            emit('preprocess',position,frameCount);
            progressAt = toc(started);
        end
        if paused
            publishPause('preprocess',position,frameCount);
            return
        end
        paused = pauseRequested();
        if paused
            if position < frameCount, emit('preprocess',position,frameCount); end
            publishPause('preprocess',position,frameCount);
            return
        end
    end
    if savePreparedImages
        if settings.background_mode ~= 0
            for group = 0:settings.pairing_mode
                writePixels(background{group+1},fullfile(directory,sprintf('background-%d.pixels',group)));
            end
        end
        marker = fullfile(directory,'images-ready');
        file = fopen([marker '.tmp'],'w');
        assert(file >= 0, 'JasmineWhite:Output', 'Unable to write prepared image completion marker.');
        fclose(file);
        publishFile([marker '.tmp'],marker);
        emit('preparedImages',frameCount,frameCount);
        if isfield(request,'preparedPublication')
            waiting = tic;
            while ~isfile(request.preparedPublication) && toc(waiting) < 600
                pause(0.1);
            end
            assert(isfile(request.preparedPublication) && strcmp(fileread(request.preparedPublication),'ok'), ...
                'JasmineWhite:Output','Unable to publish the prepared image sequence.');
        end
    end
end

function paused = prepareBackground()
    groups = 1 + (settings.pairing_mode == 1);
    sources = files;
    if isfield(request,'backgroundFiles')
        sources = request.backgroundFiles;
    end
    groupSize = floor(numel(sources) / groups);
    backgroundCount = groupSize * groups;
    assert(groupSize > 0, 'JasmineWhite:Frames', 'No usable background source images.');
    path = fullfile(request.destination,'background-checkpoint.mat');
    group = 1;
    position = 0;
    aggregate = [];
    frameClass = '';
    if checkpoint && isfile(path)
        state = load(path,'-mat');
        group = state.group;
        position = state.position;
        aggregate = state.aggregate;
        frameClass = state.frameClass;
        background = state.background;
    end
    completed = (group - 1)*groupSize + position;
    if report, emit('background', completed, backgroundCount); end
    paused = pauseRequested();
    if paused
        publishPause('background', completed, backgroundCount);
        return
    end
    while group <= groups
        indices = group:groups:backgroundCount;
        fprintf('Background %d/%d: %d source frames.\n', group, groups, numel(indices));
        for position = position+1:numel(indices)
            frame = readFrame(sources{indices(position)});
            if position == 1
                frameClass = class(frame);
                aggregate = double(frame);
            elseif settings.background_mode == 1
                aggregate = aggregate + double(frame);
            else
                aggregate = min(aggregate, double(frame));
            end
            completed = (group - 1)*groupSize + position;
            paused = pauseRequested();
            if report && (paused || toc(started) - progressAt >= 0.3 || position == numel(indices))
                emit('background', completed, backgroundCount);
                progressAt = toc(started);
            end
            if paused
                if checkpoint, saveBackground(); end
                publishPause('background', completed, backgroundCount);
                return
            end
            if mod(position, 100) == 0 || position == numel(indices)
                fprintf('Background %d/%d: %d/%d frames read.\n', group, groups, position, numel(indices));
                drawnow limitrate
            end
        end
        if settings.background_mode == 1
            aggregate = aggregate / numel(indices);
        end
        background{group} = cast(aggregate, frameClass);
        if preview, writePreview(background{group},'background',group); end
        group = group + 1;
        position = 0;
    end
    if groups == 1, background{2} = background{1}; end
    if checkpoint && ~isempty(aggregate)
        aggregate = [];
        frameClass = '';
        saveBackground();
    end

    function saveBackground()
        temp = [path '.tmp.mat'];
        state = struct('group',group,'position',position,'aggregate',aggregate, ...
            'frameClass',frameClass,'background',{background});
        save(temp,'-struct','state','-v7.3');
        publishFile(temp,path);
    end
end

function paused = pauseRequested()
    paused = ~isempty(pauseFile) && isfile(pauseFile);
end

function publishPause(phase, completed, total)
    path = fullfile(request.destination,'paused.json');
    temp = [path '.tmp'];
    file = fopen(temp,'w');
    assert(file >= 0, 'JasmineWhite:Output', 'Unable to write pause marker.');
    closeFile = onCleanup(@() fclose(file));
    marker = struct('phase',phase,'completed',completed,'total',total);
    if batch
        stride = 1 + (analysisPairing == 1);
        marker.totalPairs = floor((request.analysisImages - 2)/stride) + 1;
        if ismember(phase,{'fftSession','session'})
            marker.completedPairs = marker.totalPairs;
            if isfield(request,'chunks') && strcmp(phase,'session')
                marker.completedPairs = 0;
                if completed > 0, marker.completedPairs = request.chunks(completed).pairEnd; end
            end
        elseif ismember(phase,{'analysis','velocityValidation','imageValidation'})
            marker.completedPairs = completed;
        else
            marker.completedPairs = 0;
        end
    end
    contents = jsonencode(marker);
    assert(fprintf(file,'%s',contents) == numel(contents), ...
        'JasmineWhite:Output', 'Unable to write the complete pause marker.');
    clear closeFile
    publishFile(temp,path);
end

function publishFile(temp,path)
    [ok,message] = movefile(temp,path,'f');
    assert(ok, 'JasmineWhite:Output', 'Unable to publish %s: %s',path,message);
end

function [processed,rawFrame] = prepareFrame(index)
    if prepared
        rawFrame = readFrame(files{index});
        processed = readPrepared(index);
        assert(isequal(size(rawFrame),size(processed)) && (isempty(image_size) || isequal(size(rawFrame),image_size)), ...
            'JasmineWhite:ImageSize', 'Prepared image size differs from source frame %d.',index);
        return
    end
    [processed,rawFrame] = jasmine_prepare_frame(files,index,image_size,background,settings,roirect);
end

function writePrepared(frame,directory,index)
    writePixels(frame,fullfile(directory,sprintf('%08d.pixels',index)));
end

function writePixels(frame,path)
    types = {'uint8','uint16','single','double'};
    kind = find(strcmp(types,class(frame)));
    assert(ismatrix(frame) && isscalar(kind), 'JasmineWhite:PixelType', 'Unsupported prepared pixel type.');
    temp = [path '.tmp'];
    file = fopen(temp, 'w','ieee-le');
    assert(file >= 0, 'JasmineWhite:Output', 'Unable to open the prepared frame.');
    closeFile = onCleanup(@() fclose(file));
    assert(fwrite(file, [size(frame),kind], 'uint32') == 3, ...
        'JasmineWhite:Output', 'Unable to write the prepared frame header.');
    assert(fwrite(file,frame.',types{kind}) == numel(frame), ...
        'JasmineWhite:Output', 'Unable to write the complete prepared frame.');
    clear closeFile
    publishFile(temp,path);
end

function writePreparedImage(frame,path)
    if isfloat(frame), frame = im2uint16(frame); end
    temp = [path '.tmp.png'];
    imwrite(frame,temp);
    publishFile(temp,path);
end

function complete = isCompletePrepared(directory,index)
    path = fullfile(directory,sprintf('%08d.pixels',index));
    entry = dir(path);
    complete = false;
    if isempty(entry) || entry.isdir || entry.bytes < 12, return; end
    file = fopen(path, 'r','ieee-le');
    if file < 0, return; end
    closeFile = onCleanup(@() fclose(file));
    header = fread(file,3,'uint32')';
    bytesPerPixel = [1 2 4 8];
    complete = numel(header) == 3 && all(header > 0) && header(3) <= numel(bytesPerPixel) ...
        && entry.bytes == 12 + prod(header(1:2))*bytesPerPixel(header(3));
end

function frame = readPrepared(index)
    frame = jasmine_read_piv_pixels(fullfile(request.prepared,sprintf('%08d.pixels',index)));
end

function writePreview(frame,kind,index)
    pixels = im2uint8(frame);
    [height,width] = size(pixels);
    histogram = imhist(pixels)';
    histogram = histogram / max(1,max(histogram));
    stem = fullfile(request.destination,sprintf('%s-%d',kind,index));
    renderSize = min(1, 4096/max(width,height));
    if renderSize < 1, pixels = imresize(pixels,renderSize); end
    imwrite(pixels,[stem '.png']);
    file = fopen([stem '.json'],'w');
    assert(file >= 0, 'JasmineWhite:Output', 'Unable to write image preview metadata.');
    closeFile = onCleanup(@() fclose(file));
    fprintf(file,'%s',jsonencode(struct('width',width,'height',height,'histogram',histogram)));
end

function emit(phase, completed, total, skipped, message, chunk)
    file = fopen(progressFile, 'a', 'n', 'UTF-8');
    assert(file >= 0, 'JasmineWhite:Output', 'Unable to write progress.');
    closeFile = onCleanup(@() fclose(file));
    event = struct('phase',phase,'completed',completed,'total',total,'elapsedSeconds',toc(started));
    if nargin >= 4 && skipped, event.skipped = true; end
    if nargin >= 5 && ~isempty(message), event.message = message; end
    if nargin >= 6
        event.chunkIndex = chunk.chunkIndex;
        event.chunkCount = numel(request.chunks);
        event.pairStart = chunk.pairStart;
        event.pairEnd = chunk.pairEnd;
        event.frameStart = chunk.frameStart;
        event.frameEnd = chunk.frameEnd;
    end
    fprintf(file, '%s\n', jsonencode(event));
    drawnow limitrate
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
