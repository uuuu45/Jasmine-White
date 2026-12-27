function [processed,rawFrame] = jasmine_prepare_frame(files,index,image_size,background,settings,roirect)
% Shared by trials, cached preprocessing and streaming FFT workers.
    frame = import.imread_wrapper(files{index}, 1, []);
    if size(frame,3) >= 3, frame = rgb2gray(frame(:,:,1:3)); end
    rawFrame = frame;
    if ~isempty(image_size)
        assert(isequal(size(frame, [1 2]), image_size), ...
            'JasmineWhite:ROI', 'ROI image size differs from source frame %d.',index);
    end
    bg = background{1 + mod(index - 1, 2)};
    if ~isempty(bg)
        assert(isequal(size(frame),size(bg)), ...
            'JasmineWhite:ImageSize', 'Background size differs from source frame %d.',index);
        frame = max(frame - bg, 0);
    end
    limits = [0; 1];
    if settings.Autolimit
        % PIVlab Analyze All uses the default 1% / 99% stretch for each input.
        limits = stretchlim(frame);
    end
    processed = preproc.PIVlab_preproc(in=frame, roirect=roirect, clahe=settings.clahe_enable, ...
        clahesize=settings.clahe_size, highp=settings.enable_highpass, highpsize=settings.highp_size, ...
        intenscap=0, wienerwurst=settings.wienerwurst, ...
        wienerwurstsize=settings.wienerwurstsize, minintens=limits(1), maxintens=limits(2));
end
