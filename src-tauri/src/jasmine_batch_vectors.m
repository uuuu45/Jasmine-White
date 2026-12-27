function jasmine_batch_vectors(request,pairingMode,imageCount,roi,maskPositions, ...
    preparedDirectory,expectedSize,emit,started,pauseRequested,publishPause,background,settings)
stride = 1 + (pairingMode == 1);
pairCount = floor((imageCount - 2)/stride) + 1;
checkpoint = isfield(request,'checkpoint') && request.checkpoint;
previewOnly = isfield(request,'tecplotPreview') && request.tecplotPreview;
options = request.analysis;
velocityEnabled = options.velocityAuto || options.localMedian || options.interpolate;
imageEnabled = options.correlation == 1;
extended = isfield(request,'datFormat') && strcmp(request.datFormat,'extended14');
destination = request.destination;
if ~isfield(request,'sessionOutput'), request.sessionOutput = fullfile(destination,'session'); end
if isfield(request,'chunks')
    chunks = request.chunks;
else
    chunks = struct('chunkIndex',1,'pairStart',1,'pairEnd',pairCount,'frameStart',1,'frameEnd',imageCount, ...
        'path',fullfile(request.sessionOutput,'02_image_validation_session.mat'));
end
chunkCount = numel(chunks);
wantFft = ~previewOnly && isfield(request,'finalSessionOnly') && ~request.finalSessionOnly;
gridFile = fullfile(destination,'dat-grid.bin');
cursorFile = fullfile(destination,'vector-checkpoint.json');
autoFile = fullfile(destination,'global-auto-positions.mat');
cursor = struct('fft',0,'velocity',0,'final',0,'total',pairCount,'imageSize',[], ...
    'counts',zeros(1,4),'range',zeros(1,5),'published',0);
firstFrame = [];
reader = struct('directory',preparedDirectory,'files',{request.files},'settings',settings, ...
    'roi',roi,'background',{background},'imageSize',expectedSize);
if checkpoint && isfile(cursorFile)
    cursor = jsondecode(fileread(cursorFile));
    imageSize = cursor.imageSize(:)';
    cursor.counts = cursor.counts(:)';
    stageCounts = [cursor.fft,cursor.velocity,cursor.final];
    assert(cursor.total == pairCount && all(stageCounts >= 0 & stageCounts == floor(stageCounts) & stageCounts <= pairCount) ...
        && cursor.fft >= 1 && cursor.final <= cursor.fft && numel(imageSize) == 2 ...
        && all(imageSize > 0 & imageSize == floor(imageSize)) && (isempty(expectedSize) || isequal(expectedSize,imageSize)), ...
        'JasmineWhite:Checkpoint','Invalid MATLAB vector checkpoint.');
    [x,y] = readGrid(gridFile);
    assert(numel(cursor.counts) == 4 && all(cursor.counts >= 0 & cursor.counts == floor(cursor.counts)) ...
        && sum(cursor.counts) == cursor.final*numel(x), ...
        'JasmineWhite:Checkpoint','Incomplete MATLAB final vector checkpoint.');
    if ~isfield(cursor,'published'), cursor.published = 0; end
    if ~isfield(cursor,'range')
        % Rebuild the small aggregate for checkpoints from the dual-Session engine.
        cursor.range = zeros(1,5);
        if options.velocityAuto
            for pair = 1:cursor.fft
                [u,v] = readFftPair(pairPath('fft',pair),size(x));
                cursor.range = mergeRange(cursor.range,velocityRange(u,v));
            end
        end
    end
    cursor.range = cursor.range(:)';
    if cursor.final > 0 && isfile(fullfile(destination,'overlay.png')) && isfile(fullfile(destination,'trial.json'))
        emit('sample',1,pairCount);
    end
else
    firstFrame = readFrame(reader,1);
    imageSize = size(firstFrame);
    cursor.imageSize = imageSize;
end
reader.imageSize = imageSize;
converted = mask.convert_masks_to_binary(imageSize,maskPositions);
if pauseStage('analysis',cursor.fft,pairCount), return; end

if ~previewOnly
    targets = arrayfun(@(c) sessionTarget(destination,c.path,c.pairStart,c.pairEnd,true),chunks);
    if wantFft
        fftTarget = sessionTarget(destination,fullfile(request.sessionOutput,'01_fft_session.mat'),1,pairCount,false);
        targets(end+1) = fftTarget;
    end
    if jasmine_save_sessions(request,roi,maskPositions,imageSize,stride,background,targets,@shouldPause)
        publishPause('analysis',cursor.fft,pairCount);
        return
    end
end

if cursor.fft == 0
    secondFrame = readFrame(reader,2);
    [x,y,bounds] = saveFftPair(1,firstFrame,secondFrame,destination,roi,converted,options,imageSize,[],[]);
    writeBinary(gridFile,[size(x,2),size(x,1)],{x,y});
    advanceFft(1,bounds);
    clear secondFrame
end
if pauseStage('analysis',cursor.fft,pairCount), return; end
[pool,workers,blockSize,message] = openProcessPool(request,pairCount-cursor.final,chunkCount);
if ~isempty(pool), closePool = onCleanup(@() delete(pool)); end
emit('notice',0,0,false,message);
context = struct('destination',destination,'reader',reader,'converted',converted, ...
    'options',options,'x',x,'y',y,'stride',stride);
if workers > 1, context = parallel.pool.Constant(context); end
autoPositions = [];
if options.velocityAuto
    % Pass A: finish the global range before validating or removing any FFT input.
    for k = 1:chunkCount
        if runFft(chunks(k)), return; end
    end
    if size(x,1) > 1
        if isfile(autoFile)
            saved = load(autoFile,'globalAutoPositions');
            autoPositions = saved.globalAutoPositions;
        else
            assert(cursor.published == 0,'JasmineWhite:Checkpoint','Missing global velocity region.');
            stages = jasmine_vector_stages();
            scale = 1.0;
            if isfield(options,'velocityAutoScale') && isnumeric(options.velocityAutoScale) && isfinite(options.velocityAutoScale)
                scale = double(options.velocityAutoScale);
            end
            [autoPositions,paused] = stages.autoPositions(destination,numel(x),pairCount,cursor.range,@shouldPause,scale);
            if paused
                publishPause('analysis',cursor.fft,pairCount);
                return
            end
            savePositions(autoFile,autoPositions);
        end
    end
end
if imageEnabled || ~velocityEnabled, emit('velocityValidation',0,pairCount,true); end
if ~imageEnabled, emit('imageValidation',0,pairCount,true); end

% Without Auto, FFT and validation are closed over exactly one chunk at a time.
% With Auto, this is pass B and every worker receives the same polygon.
for k = 1:chunkCount
    chunk = chunks(k);
    if k <= cursor.published
        assert(isfile(chunk.path) && cursor.final >= chunk.pairEnd, ...
            'JasmineWhite:Checkpoint','Missing previously published Session: %s',chunk.path);
        continue
    end
    if ~options.velocityAuto && runFft(chunk), return; end
    if wantFft && ~isfile(fftTarget.path)
        if jasmine_session_results(fftTarget,destination,x,y,chunk.pairStart,chunk.pairEnd,[],@shouldPause)
            publishPause('fftSession',0,1);
            return
        end
        if k == chunkCount
            publishFile(fftTarget.template,fftTarget.path);
            step('fftSession',1,1,chunk);
        end
    end
    if runValidation(chunk), return; end
    if ~previewOnly
        if ~isfile(chunk.path)
            if jasmine_session_results(targets(k),destination,x,y,chunk.pairStart,chunk.pairEnd,autoPositions,@shouldPause)
                publishPause('session',k-1,chunkCount);
                return
            end
            publishFile(targets(k).template,chunk.path);
        end
        % Only durable Session files allow the corresponding raw fields to be removed.
        for pair = chunk.pairStart:chunk.pairEnd
            discard(pairPath('fft',pair));
            discard(pairPath('filtered-type',pair));
        end
        cursor.published = k;
        commitPair();
        step('session',k,chunkCount,chunk);
        if pauseStage('session',k,chunkCount), return; end
    end
end
assert(cursor.final == pairCount && sum(cursor.counts) == pairCount*numel(x), ...
    'JasmineWhite:Output','Vector results are incomplete.');
writeJson(fullfile(destination,'summary.json'), ...
    struct('images',imageCount,'pairs',pairCount,'counts',cursor.counts,'elapsedSeconds',toc(started)));

    function paused = runFft(part)
        paused = false;
        if cursor.fft > part.pairEnd, return; end
        step('analysis',cursor.fft,pairCount,part);
        while cursor.fft < part.pairEnd
            paused = pauseStage('analysis',cursor.fft,pairCount);
            if paused, return; end
            starts = cursor.fft+1:blockSize:min(part.pairEnd,cursor.fft+blockSize*workers);
            ranges = fftBlocks(starts,blockSize,part.pairEnd,workers,context);
            advanceFft(min(part.pairEnd,starts(end)+blockSize-1),ranges);
            step('analysis',cursor.fft,pairCount,part);
        end
        paused = pauseStage('analysis',cursor.fft,pairCount);
    end

    function advanceFft(completed,ranges)
        cursor.fft = completed;
        for row = 1:size(ranges,1)
            cursor.range = mergeRange(cursor.range,ranges(row,:));
        end
        commitPair();
    end

    function paused = runValidation(part)
        phase = 'velocityValidation';
        if imageEnabled, phase = 'imageValidation'; end
        if velocityEnabled || imageEnabled, step(phase,cursor.final,pairCount,part); end
        paused = pauseStage(phase,cursor.final,pairCount);
        if paused, return; end
        while cursor.final < part.pairEnd
            first = cursor.final+1;
            last = min(part.pairEnd,cursor.final+blockSize*workers);
            [counts,sample] = validateChunk(first,last,destination,x,y,options,workers,autoPositions,extended,previewOnly);
            if first == 1
                if isempty(firstFrame), firstFrame = readFrame(reader,1); end
                jasmine_trial_vectors(destination,firstFrame,converted,roi,x,y,sample.u,sample.v, ...
                    sample.rawU,sample.rawV,sample.status,sample.autoApplied);
                firstFrame = [];
                emit('sample',1,pairCount);
            end
            cursor.counts = cursor.counts + counts;
            cursor.final = last;
            cursor.velocity = last;
            commitPair();
            if velocityEnabled || imageEnabled, step(phase,last,pairCount,part); end
            paused = pauseStage(phase,last,pairCount);
            if paused, return; end
        end
    end

    function step(phase,completed,total,part)
        if isfield(request,'chunks')
            emit(phase,completed,total,false,'',part);
        else
            emit(phase,completed,total);
        end
    end

    function path = pairPath(prefix,index)
        path = fullfile(destination,sprintf('%s-%08d.bin',prefix,index));
    end

    function commitPair()
        if checkpoint, writeJson(cursorFile,cursor); end
    end

    function paused = shouldPause()
        paused = checkpoint && pauseRequested();
    end

    function paused = pauseStage(phase,completed,total)
        paused = shouldPause();
        if paused, publishPause(phase,completed,total); end
    end
end

function target = sessionTarget(directory,path,first,last,filtered)
[~,name] = fileparts(path);
target = struct('path',path,'template',fullfile(directory,'session',[name '.template.mat']), ...
    'pairStart',first,'pairEnd',last,'filtered',filtered);
end

function discard(path)
if isfile(path), delete(path); end
end

function savePositions(path,globalAutoPositions)
temp = [path '.tmp.mat'];
save(temp,'globalAutoPositions');
publishFile(temp,path);
end

function [pool,workers,blockSize,message] = openProcessPool(request,remaining,chunkCount)
pool = [];
mode = 'normal';
if isfield(request,'performanceMode'), mode = request.performanceMode; end
switch mode
    case 'eco'
        maxWorkers = 3; targetThreads = 6; reserveGB = 3; util = 0.60; blockSize = 8;
    case 'normal'
        maxWorkers = 6; targetThreads = 12; reserveGB = 2; util = 0.80; blockSize = 16;
    case 'fast'
        maxWorkers = 10; targetThreads = 18; reserveGB = 1; util = 0.92; blockSize = 32;
    otherwise
        error('JasmineWhite:Mode','Unknown performance mode.');
end
if isfield(request,'validationWorkers') && request.validationWorkers > 0, maxWorkers = request.validationWorkers; end
cpuCount = feature('numcores');
if isfield(request,'validationCpuCount'), cpuCount = request.validationCpuCount; end
memLimit = maxWorkers;
if ispc
    [~,system] = memory;
    availGB = system.PhysicalMemory.Available / 1024^3;
    budgetGB = max(0,(availGB-reserveGB)*util);
    memLimit = max(1,floor(budgetGB/0.85));
end
workers = max(1,min([maxWorkers,memLimit,remaining]));
reason = '';
if workers > 1
    try
        cluster = parcluster('Processes');
        workers = min(workers,cluster.NumWorkers);
        if workers > 1
            pool = parpool('Processes',workers);
            workers = pool.NumWorkers;
            threadsPerWorker = max(1,floor(min(cpuCount,targetThreads)/workers));
            setup = parfevalOnAll(pool,@maxNumCompThreads,0,threadsPerWorker);
            wait(setup);
            if ~isempty(setup.Error), throw(setup.Error); end
        end
    catch err
        if ~isempty(pool), delete(pool); pool = []; end
        workers = 1;
        reason = [' 并行池不可用，回退到串行。' err.message];
    end
end
threadsPerWorker = max(1,floor(min(cpuCount,targetThreads)/workers));
if workers == 1, maxNumCompThreads(threadsPerWorker); end
message = sprintf('MATLAB %s 档，%d 个进程，每进程 %d 个线程，每块 %d 对，共 %d 段。%s', ...
    mode,workers,threadsPerWorker,blockSize,chunkCount,reason);
end

function ranges = fftBlocks(starts,blockSize,last,workers,shared)
ranges = zeros(numel(starts),5);
if workers == 1
    ranges(1,:) = fftBlock(shared,starts(1),min(last,starts(1)+blockSize-1));
else
    parfor (block = 1:numel(starts), workers)
        % Only the parallel.pool.Constant handle is broadcast, never its payload.
        ranges(block,:) = fftBlock(shared.Value,starts(block),min(last,starts(block)+blockSize-1)); %#ok<PFBNS>
    end
end
end

function bounds = fftBlock(context,firstPair,lastPair)
bounds = zeros(1,5);
B = [];
for pair = firstPair:lastPair
    first = (pair-1)*context.stride+1;
    if context.stride == 1 && ~isempty(B)
        A = B;
    else
        A = readFrame(context.reader,first);
    end
    B = readFrame(context.reader,first+1);
    [~,~,current] = saveFftPair(pair,A,B,context.destination,context.reader.roi,context.converted, ...
        context.options,context.reader.imageSize,context.x,context.y);
    bounds = mergeRange(bounds,current);
end
end

function frame = readFrame(reader,index)
if isempty(reader.directory)
    frame = jasmine_prepare_frame(reader.files,index,reader.imageSize,reader.background,reader.settings,reader.roi);
else
    frame = jasmine_read_piv_pixels(fullfile(reader.directory,sprintf('%08d.pixels',index)));
    if ~isempty(reader.imageSize)
        assert(isequal(size(frame),reader.imageSize),'JasmineWhite:ROI','Image size differs at frame %d.',index);
    end
end
end

function bounds = velocityRange(u,v)
valid = isfinite(u) & isfinite(v);
bounds = zeros(1,5);
if any(valid(:))
    u = u(valid); v = v(valid);
    bounds = [double([min(u(:)),max(u(:)),min(v(:)),max(v(:))]),nnz(valid)];
end
end

function result = mergeRange(a,b)
if a(5) == 0, result = b; return; end
if b(5) == 0, result = a; return; end
result = [min(a(1),b(1)),max(a(2),b(2)),min(a(3),b(3)),max(a(4),b(4)),a(5)+b(5)];
end

function [x,y,bounds] = saveFftPair(pair,A,B,destination,roi,converted,options,imageSize,x,y)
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
bounds = zeros(1,5);
if options.velocityAuto, bounds = velocityRange(single(u),single(v)); end
path = fullfile(destination,sprintf('fft-%08d.bin',pair));
writeBinary(path,[],{u,v,type,peakU,peakV,quality,uncertainty});
end

function [totals,sample] = validateChunk(first,last,destination,x,y,options,workers,autoPositions,extended,previewOnly)
% Workers commit their own binary fields. Only counters and one preview cross
% the process boundary, regardless of the number of vectors in a block.
count = last-first+1;
counts = zeros(count,4);
samples = cell(count,1);
if workers == 1
    for offset = 1:count
        [counts(offset,:),samples{offset}] = validatePair(first+offset-1,destination,x,y,options,autoPositions,extended,previewOnly);
    end
else
    parfor (offset = 1:count, workers)
        [counts(offset,:),samples{offset}] = validatePair(first+offset-1,destination,x,y,options,autoPositions,extended,previewOnly);
    end
end
totals = sum(counts,1);
sample = samples{1};
end

function [counts,sample] = validatePair(index,destination,x,y,options,autoPositions,extended,previewOnly)
path = fullfile(destination,sprintf('fft-%08d.bin',index));
[rawU,rawV,type,u2,v2,correlation,uncertainty] = readFftPair(path,size(x));
stages = jasmine_vector_stages();
[applyValidation,autoApplied,regionCleanup] = stages.validation(x,y,rawU,rawV,type,u2,v2,correlation,options,autoPositions); %#ok<ASGLU>
if extended && options.interpolate
    [u,v,status,filteredType,derivativeU,derivativeV] = applyValidation(options.correlation);
    writeBinary(fullfile(destination,sprintf('derivative-%08d.bin',index)),[],{derivativeU,derivativeV});
else
    [u,v,status,filteredType] = applyValidation(options.correlation);
end
clear regionCleanup applyValidation
writeBinary(fullfile(destination,sprintf('dat-%08d.bin',index)),[],{u,v,correlation,uncertainty});
if ~previewOnly
    writeBinary(fullfile(destination,sprintf('filtered-type-%08d.bin',index)),[],{filteredType});
end
counts = histcounts(status,-0.5:1:3.5);
sample = [];
if index == 1
    sample = struct('u',u,'v',v,'rawU',rawU,'rawV',rawV,'status',status,'autoApplied',autoApplied);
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
