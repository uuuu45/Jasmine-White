function jasmine_batch_vectors(request,pairingMode,imageCount,roi,maskPositions, ...
    preparedDirectory,expectedSize,emit,started,pauseRequested,publishPause,background)
stride = 1 + (pairingMode == 1);
pairCount = floor((imageCount - 2)/stride) + 1;
checkpoint = isfield(request,'checkpoint') && request.checkpoint;
previewOnly = isfield(request,'tecplotPreview') && request.tecplotPreview;
options = request.analysis;
velocityEnabled = options.velocityAuto || options.localMedian || options.interpolate;
imageEnabled = options.correlation == 1;
readPrepared = @(index) readPreparedFrame(preparedDirectory,index,expectedSize);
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
if pauseStage('analysis',cursor.fft,false), return; end
if cursor.fft == 0
    A = readPrepared(1);
    B = readPrepared(2);
    imageSize = size(A);
    cursor.imageSize = imageSize;
    converted = mask.convert_masks_to_binary(imageSize,maskPositions);
    [x,y] = saveFftPair(1,A,B,request.destination,roi,converted,options,imageSize,[],[]);
    writeBinary(gridFile,[size(x,2),size(x,1)],{x,y});
    advanceFft(1);
    clear A B
end
if pauseStage('analysis',cursor.fft,false), return; end

workers = 1;
if cursor.fft < pairCount
    [pool,workers,message] = openProcessPool(request,pairCount-cursor.fft);
    if ~isempty(pool), closePool = onCleanup(@() delete(pool)); end
    emit('notice',0,0,false,message);
    context = struct('destination',request.destination,'preparedDirectory',preparedDirectory, ...
        'roi',roi,'converted',converted,'options',options,'imageSize',imageSize,'x',x,'y',y);
    if workers > 1
        emit('notice',0,0,false,sprintf('MATLAB FFT 使用 %d 个工作进程。',workers));
        constant = parallel.pool.Constant(context);
        blockSize = 4;
        while cursor.fft < pairCount
            starts = cursor.fft+1:blockSize:min(pairCount,cursor.fft+blockSize*workers);
            try
                runParallelFft(starts,blockSize,pairCount,stride,workers,constant);
            catch err
                clear constant closePool
                workers = 1;
                emit('notice',0,0,false,['MATLAB FFT 并行执行失败，当前批次回退到串行：' err.message]);
                break
            end
            advanceFft(min(pairCount,starts(end)+blockSize-1));
            if pauseStage('analysis',cursor.fft,false), return; end
        end
        clear constant
    else
        emit('notice',0,0,false,'MATLAB FFT 使用串行模式。');
    end
    B = [];
    for pair = cursor.fft+1:pairCount
        if pauseStage('analysis',cursor.fft,false), return; end
        first = (pair-1)*stride+1;
        if stride == 1 && ~isempty(B), A = B; else, A = readPrepared(first); end
        B = readPrepared(first+1);
        saveFftPair(pair,A,B,context.destination,roi,converted,options,imageSize,x,y);
        advanceFft(pair);
    end
    clear A B context
end
if pauseStage('analysis',cursor.fft,false), return; end
% Native Session creation starts PIVlab_GUI(1), which closes any active pool.
clear closePool
if ~previewOnly && saveSession(1,'fftSession','01_fft_session.mat'), return; end

autoPositions = [];
if options.velocityAuto && cursor.final < pairCount && size(x,1) > 1
    autoPositions = batchAutoPositions(request.destination,x,y,pairCount);
end
workers = 1;
if cursor.final < pairCount && (velocityEnabled || imageEnabled)
    [pool,workers,message] = openProcessPool(request,pairCount-cursor.final);
    if ~isempty(pool), closePool = onCleanup(@() delete(pool)); end
    emit('notice',0,0,false,message);
end

if imageEnabled
    % The correlation-enabled filter already starts from raw FFT and applies the velocity filters.
    if velocityEnabled && cursor.velocity < pairCount
        emit('notice',0,0,false,'速度校核与插补已并入图像校核，按原参数执行。');
    end
    emit('velocityValidation',0,pairCount,true);
    cursor.velocity = pairCount;
    commitPair();
    if runValidation('imageValidation',true), return; end
else
    if runValidation('velocityValidation',false), return; end
    emit('imageValidation',0,pairCount,true);
end
clear closePool

assert(cursor.final == pairCount && sum(cursor.counts) == pairCount*numel(x), ...
    'JasmineWhite:Output', 'Vector results are incomplete.');
if ~previewOnly && saveSession(2,'session','02_image_validation_session.mat'), return; end
writeJson(fullfile(request.destination,'summary.json'), ...
    struct('images',imageCount,'pairs',pairCount,'counts',cursor.counts,'elapsedSeconds',toc(started)));

    function advanceFft(completed)
        cursor.fft = completed;
        commitPair();
        reportAdvance('analysis',completed);
    end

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
        chunkSize = max(1,2*workers*(workers > 1));
        destination = request.destination;
        for first = completed+1:chunkSize:pairCount
            paused = pauseStage(phase,completed,skipped);
            if paused, return; end
            last = min(first+chunkSize-1,pairCount);
            results = validateChunk(first,last,destination,x,y,options,useCorrelation,writesFinal,workers,autoPositions);
            for index = first:last
                if writesFinal
                    result = results{index-first+1};
                    writeBinary(pairPath('dat',index),[],{result.u,result.v,result.correlation,result.uncertainty});
                    writeBinary(pairPath('filtered-type',index),[],{result.filteredType});
                    if options.interpolate
                        writeBinary(pairPath('derivative',index),[],{result.derivativeU,result.derivativeV});
                    end
                    if index == 1
                        previewFrame = readPrepared(1);
                        jasmine_trial_vectors(destination,previewFrame,converted,roi,x,y,result.u,result.v, ...
                            result.rawU,result.rawV,result.status,result.autoApplied);
                    end
                    cursor.counts = cursor.counts + result.counts;
                    cursor.final = index;
                end
                if ~useCorrelation, cursor.velocity = index; end
                completed = index;
                commitPair();
                if writesFinal && index == 1, emit('sample',1,pairCount); end
                if ~skipped, reportAdvance(phase,completed); end
            end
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
            sessionDir = fullfile(request.destination,'session');
            if isfield(request,'sessionOutput'), sessionDir = request.sessionOutput; end
            completed = double(isfile(fullfile(sessionDir,name)));
            publishPause(phase,completed,1);
        end
    end

    function paused = sessionPauseRequested()
        paused = checkpoint && pauseRequested();
    end
end

function [pool,workers,message] = openProcessPool(request,remaining)
pool = [];
workers = 1;
message = 'MATLAB 使用 1 个工作进程（串行）。';
if ~isfield(request,'validationWorkers') || request.validationWorkers == 1, return; end
requested = request.validationWorkers;
cpuCount = request.validationCpuCount;
automatic = requested == 0;
if automatic
    if remaining < 32, return; end
    requested = min(8,max(1,floor(cpuCount/2)));
end
limit = cpuCount;
if ispc
    [~,system] = memory;
    limit = min(limit,max(1,floor(system.PhysicalMemory.Available / (2*1024^3))-1));
end
desired = min([requested,remaining,limit]);
if desired < 2, return; end
if isempty(ver('parallel')) || ~license('test','Distrib_Computing_Toolbox')
    message = 'Parallel Computing Toolbox 不可用，MATLAB 回退到串行。';
    return
end
try
    cluster = parcluster('Processes');
    desired = min(desired,cluster.NumWorkers);
    if desired < 2, return; end
    storage = fullfile(request.destination,'validation-pool');
    if ~isfolder(storage)
        [made,errorMessage] = mkdir(storage);
        assert(made,'JasmineWhite:Output','Unable to create worker directory: %s',errorMessage);
    end
    cluster.JobStorageLocation = storage;
    pool = parpool(cluster,desired);
    workers = pool.NumWorkers;
    if automatic
        message = sprintf('MATLAB 自动分配 %d 个工作进程。',workers);
    elseif workers < requested
        message = sprintf('MATLAB 使用 %d 个工作进程（请求 %d，受当前资源或配置限制）。',workers,requested);
    else
        message = sprintf('MATLAB 使用 %d 个工作进程。',workers);
    end
catch err
    message = sprintf('MATLAB 并行池无法启动，回退到串行：%s',err.message);
end
end

function runParallelFft(starts,blockSize,total,stride,workers,constant)
parfor (block = 1:numel(starts), workers)
    context = constant.Value;
    firstPair = starts(block);
    lastPair = min(total,firstPair+blockSize-1);
    B = [];
    for pair = firstPair:lastPair
        first = (pair-1)*stride+1;
        if stride == 1 && ~isempty(B)
            A = B;
        else
            A = readPreparedFrame(context.preparedDirectory,first,context.imageSize);
        end
        B = readPreparedFrame(context.preparedDirectory,first+1,context.imageSize);
        saveFftPair(pair,A,B,context.destination,context.roi,context.converted,context.options, ...
            context.imageSize,context.x,context.y);
    end
end
end

function frame = readPreparedFrame(directory,index,expectedSize)
frame = jasmine_read_piv_pixels(fullfile(directory,sprintf('%08d.pixels',index)));
if ~isempty(expectedSize)
    assert(isequal(size(frame),expectedSize), ...
        'JasmineWhite:ROI', 'ROI image size differs from source frame %d.',index);
end
end

function [x,y] = saveFftPair(pair,A,B,destination,roi,converted,options,imageSize,x,y)
assert(isequal(size(A),imageSize), ...
    'JasmineWhite:ImageSize', 'Image dimensions changed at pair %d.',pair);
stages = jasmine_vector_stages();
[gx,gy,u,v,type,peakU,peakV,quality,uncertainty] = stages.fft(A,B,roi,converted,options);
if pair == 1
    x = single(gx);
    y = single(gy);
else
    assert(isequal(single(gx),x) && isequal(single(gy),y), ...
        'JasmineWhite:Grid', 'The vector grid changed at pair %d.',pair);
end
if isempty(peakU), peakU = nan(size(x),'single'); end
if isempty(peakV), peakV = nan(size(x),'single'); end
if isempty(quality), quality = zeros(size(x),'single'); end
if isempty(uncertainty), uncertainty = zeros(size(x),'single'); end
path = fullfile(destination,sprintf('fft-%08d.bin',pair));
writeBinary(path,[],{u,v,type,peakU,peakV,quality,uncertainty});
end

function positions = batchAutoPositions(destination,x,y,total)
results = cell(4,total);
for index = 1:total
    path = fullfile(destination,sprintf('fft-%08d.bin',index));
    [u,v] = readFftPair(path,size(x));
    results(:,index) = {x;y;u;v};
end
stages = jasmine_vector_stages();
positions = stages.autoPositions(results);
end

function results = validateChunk(first,last,destination,x,y,options,useCorrelation,writesFinal,workers,autoPositions)
count = last-first+1;
results = cell(1,count);
if workers == 1
    for offset = 1:count
        results{offset} = validatePair(first+offset-1,destination,x,y,options,useCorrelation,writesFinal,autoPositions);
    end
else
    parfor (offset = 1:count, workers)
        results{offset} = validatePair(first+offset-1,destination,x,y,options,useCorrelation,writesFinal,autoPositions);
    end
end
end

function result = validatePair(index,destination,x,y,options,useCorrelation,writesFinal,autoPositions)
path = fullfile(destination,sprintf('fft-%08d.bin',index));
[rawU,rawV,type,u2,v2,correlation,uncertainty] = readFftPair(path,size(x));
stages = jasmine_vector_stages();
[applyValidation,autoApplied,regionCleanup] = stages.validation(x,y,rawU,rawV,type,u2,v2,correlation,options,autoPositions);
[u,v,status,filteredType,derivativeU,derivativeV] = applyValidation(useCorrelation);
clear regionCleanup applyValidation
result = [];
if writesFinal
    result = struct('u',u,'v',v,'correlation',correlation,'uncertainty',uncertainty, ...
        'filteredType',filteredType,'derivativeU',derivativeU,'derivativeV',derivativeV,'counts',histcounts(status,-0.5:1:3.5));
    if index == 1
        result.rawU = rawU;
        result.rawV = rawV;
        result.status = status;
        result.autoApplied = autoApplied;
    end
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
