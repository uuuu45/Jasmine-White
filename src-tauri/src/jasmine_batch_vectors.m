function jasmine_batch_vectors(request,pairingMode,imageCount,roi,maskPositions, ...
    readPrepared,emit,started,pauseRequested,publishPause,background)
stride = 1 + (pairingMode == 1);
pairCount = floor((imageCount - 2)/stride) + 1;
checkpoint = isfield(request,'checkpoint') && request.checkpoint;
options = request.analysis;
velocityEnabled = options.velocityAuto || options.localMedian || options.interpolate;
imageEnabled = options.correlation == 1;
stages = jasmine_vector_stages();
gridFile = fullfile(request.destination,'dat-grid.bin');
cursorFile = fullfile(request.destination,'vector-checkpoint.json');
cursor = struct('fft',0,'velocity',0,'final',0,'total',pairCount,'imageSize',[],'counts',zeros(1,4));
if checkpoint && isfile(cursorFile)
    cursor = jsondecode(fileread(cursorFile));
    imageSize = cursor.imageSize(:)';
    cursor.counts = cursor.counts(:)';
    stageCounts = [cursor.fft,cursor.velocity,cursor.final];
    assert(cursor.total == pairCount && all(stageCounts >= 0 & stageCounts == floor(stageCounts) & stageCounts <= pairCount) ...
        && cursor.fft >= 1 && numel(imageSize) == 2 && all(imageSize > 0 & imageSize == floor(imageSize)) ...
        && (cursor.fft == pairCount || all(stageCounts(2:3) == 0)), ...
        'JasmineWhite:Checkpoint', 'Invalid MATLAB vector stage checkpoint.');
    [x,y] = readGrid(gridFile);
    assert(numel(cursor.counts) == 4 && all(cursor.counts >= 0 & cursor.counts == floor(cursor.counts)) ...
        && sum(cursor.counts) == cursor.final*numel(x), ...
        'JasmineWhite:Checkpoint', 'Incomplete MATLAB final vector checkpoint.');
    if imageEnabled
        assert(~velocityEnabled || cursor.final == 0 || cursor.velocity == pairCount, ...
            'JasmineWhite:Checkpoint', 'Image validation preceded velocity validation.');
    else
        assert(cursor.final == cursor.velocity, ...
            'JasmineWhite:Checkpoint', 'Final vectors do not match completed velocity validation.');
    end
    converted = mask.convert_masks_to_binary(imageSize,maskPositions);
    if cursor.final > 0 && isfile(fullfile(request.destination,'overlay.png')) ...
            && isfile(fullfile(request.destination,'trial.json'))
        emit('sample',1,pairCount);
    end
end

emit('analysis',cursor.fft,pairCount);
progressAt = -inf;
firstPending = cursor.fft + 1;
for pair = firstPending:pairCount
    if pauseStage('analysis',cursor.fft,false), return; end
    first = (pair - 1)*stride + 1;
    if pair > firstPending && stride == 1
        A = B;
    else
        A = readPrepared(first);
    end
    if pair == 1
        imageSize = size(A);
        cursor.imageSize = imageSize;
        converted = mask.convert_masks_to_binary(imageSize,maskPositions);
    end
    B = readPrepared(first + 1);
    assert(isequal(size(A),imageSize), ...
        'JasmineWhite:ImageSize', 'Image dimensions changed at pair %d.',pair);
    [gx,gy,fftU,fftV,fftType,peakU,peakV,quality,uncertainty] = stages.fft(A,B,roi,converted,options);
    if pair == 1
        x = single(gx);
        y = single(gy);
        writeBinary(gridFile,[size(x,2),size(x,1)],{x,y});
    else
        assert(isequal(single(gx),x) && isequal(single(gy),y), ...
            'JasmineWhite:Grid', 'The vector grid changed at pair %d.',pair);
    end
    if isempty(peakU), peakU = nan(size(x),'single'); end
    if isempty(peakV), peakV = nan(size(x),'single'); end
    if isempty(quality), quality = zeros(size(x),'single'); end
    if isempty(uncertainty), uncertainty = zeros(size(x),'single'); end
    writeBinary(pairPath('fft',pair),[],{fftU,fftV,fftType,peakU,peakV,quality,uncertainty});
    cursor.fft = pair;
    commitPair();
    reportAdvance('analysis',cursor.fft);
    if pauseStage('analysis',cursor.fft,false), return; end
end
clear A B fftU fftV fftType peakU peakV quality uncertainty
if pauseStage('analysis',cursor.fft,false), return; end
if saveSession(1,'fftSession','01_fft_session.mat'), return; end

if velocityEnabled || ~imageEnabled
    if runValidation('velocityValidation',false), return; end
else
    emit('velocityValidation',0,pairCount,true);
end
if imageEnabled
    if runValidation('imageValidation',true), return; end
else
    emit('imageValidation',0,pairCount,true);
end

assert(cursor.final == pairCount && sum(cursor.counts) == pairCount*numel(x), ...
    'JasmineWhite:Output', 'Vector results are incomplete.');
if saveSession(2,'session','02_image_validation_session.mat'), return; end
writeJson(fullfile(request.destination,'summary.json'), ...
    struct('images',imageCount,'pairs',pairCount,'counts',cursor.counts,'elapsedSeconds',toc(started)));

    function paused = runValidation(phase,useCorrelation)
        writesFinal = useCorrelation || ~imageEnabled;
        skipped = ~useCorrelation && ~velocityEnabled;
        if useCorrelation
            completed = cursor.final;
        else
            completed = cursor.velocity;
        end
        if skipped
            emit(phase,0,pairCount,true);
        else
            emit(phase,completed,pairCount);
        end
        progressAt = -inf;
        for index = completed+1:pairCount
            paused = pauseStage(phase,completed,skipped);
            if paused, return; end
            [rawU,rawV,type,u2,v2,correlation,uncertaintyMap] = readFftPair(pairPath('fft',index),size(x));
            [applyValidation,autoApplied,regionCleanup] = stages.validation(x,y,rawU,rawV,type,u2,v2,correlation,options);
            [u,v,status,filteredType] = applyValidation(useCorrelation);
            clear regionCleanup applyValidation
            if writesFinal
                assert(isequal(size(u),size(x)), ...
                    'JasmineWhite:Output', 'Output field does not match the grid.');
                writeBinary(pairPath('dat',index),[],{u,v,correlation,uncertaintyMap});
                writeBinary(pairPath('filtered-type',index),[],{filteredType});
                if index == 1
                    previewFrame = readPrepared(1);
                    jasmine_trial_vectors(request.destination,previewFrame,converted,roi,x,y,u,v,rawU,rawV,status,autoApplied);
                end
                cursor.counts = cursor.counts + histcounts(status,-0.5:1:3.5);
                cursor.final = index;
            end
            if ~useCorrelation, cursor.velocity = index; end
            completed = index;
            commitPair();
            if writesFinal && index == 1, emit('sample',1,pairCount); end
            if ~skipped, reportAdvance(phase,completed); end
            paused = pauseStage(phase,completed,skipped);
            if paused, return; end
        end
        paused = pauseStage(phase,completed,skipped);
    end

    function path = pairPath(prefix,index)
        path = fullfile(request.destination,sprintf('%s-%08d.bin',prefix,index));
    end

    function commitPair()
        if checkpoint, writeJson(cursorFile,cursor); end
    end

    function reportAdvance(phase,completed)
        elapsed = toc(started);
        if elapsed - progressAt >= 0.3 || completed == pairCount
            emit(phase,completed,pairCount);
            progressAt = elapsed;
        end
    end

    function paused = pauseStage(phase,completed,skipped)
        paused = checkpoint && pauseRequested();
        if paused
            if ~skipped, emit(phase,completed,pairCount); end
            publishPause(phase,completed,pairCount);
        end
    end

    function paused = saveSession(stage,phase,name)
        paused = jasmine_save_sessions(request,roi,maskPositions,imageSize,x,y,pairCount,stride,background, ...
            @sessionPauseRequested,emit,stage);
        if paused
            completed = double(isfile(fullfile(request.destination,'session',name)));
            publishPause(phase,completed,1);
        end
    end

    function paused = sessionPauseRequested()
        paused = checkpoint && pauseRequested();
    end
end

function varargout = readFftPair(path,gridSize)
file = fopen(path,'r','ieee-le');
assert(file >= 0, 'JasmineWhite:Checkpoint', 'Missing FFT pair file: %s.',path);
closeFile = onCleanup(@() fclose(file));
varargout = cell(1,7);
for index = 1:numel(varargout)
    [values,count] = fread(file,fliplr(gridSize),'*single');
    assert(count == prod(gridSize), ...
        'JasmineWhite:Checkpoint', 'Incomplete FFT pair file: %s.',path);
    varargout{index} = values.';
end
assert(isempty(fread(file,1,'uint8')), ...
    'JasmineWhite:Checkpoint', 'Unexpected data in FFT pair file: %s.',path);
end

function [x,y] = readGrid(path)
file = fopen(path,'r','ieee-le');
assert(file >= 0, 'JasmineWhite:Checkpoint', 'Missing DAT grid checkpoint.');
closeFile = onCleanup(@() fclose(file));
dimensions = fread(file,2,'uint32')';
assert(numel(dimensions) == 2 && all(dimensions > 0), 'JasmineWhite:Checkpoint', 'Invalid DAT grid checkpoint.');
[x, xCount] = fread(file,dimensions,'*single');
[y, yCount] = fread(file,dimensions,'*single');
assert(xCount == prod(dimensions) && yCount == xCount && isempty(fread(file,1,'uint8')), ...
    'JasmineWhite:Checkpoint', 'Incomplete DAT grid checkpoint.');
x = x.';
y = y.';
end

function writeBinary(path,dimensions,fields)
temp = [path '.tmp'];
file = fopen(temp,'w','ieee-le');
assert(file >= 0, 'JasmineWhite:Output', 'Unable to write %s.',path);
closeFile = onCleanup(@() fclose(file));
assert(fwrite(file,dimensions,'uint32') == numel(dimensions), ...
    'JasmineWhite:Output', 'Unable to write grid dimensions.');
gridSize = size(fields{1});
for index = 1:numel(fields)
    field = fields{index};
    assert(isequal(size(field),gridSize), 'JasmineWhite:Output', 'Output field does not match the grid.');
    assert(fwrite(file,field.','single') == numel(field), ...
        'JasmineWhite:Output', 'Unable to write the complete %s.',path);
end
clear closeFile
publishFile(temp,path);
end

function writeJson(path,value)
temp = [path '.tmp'];
file = fopen(temp,'w');
assert(file >= 0, 'JasmineWhite:Output', 'Unable to write %s.',path);
closeFile = onCleanup(@() fclose(file));
contents = jsonencode(value);
assert(fprintf(file,'%s',contents) == numel(contents), ...
    'JasmineWhite:Output', 'Unable to write the complete %s.',path);
clear closeFile
publishFile(temp,path);
end

function publishFile(temp,path)
[ok,message] = movefile(temp,path,'f');
assert(ok, 'JasmineWhite:Output', 'Unable to publish %s: %s',path,message);
end
