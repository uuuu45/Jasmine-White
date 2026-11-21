function jasmine_trial_vectors(destination, A, converted, roirect, x,y,u,v,rawU,rawV,status,autoApplied)
imageSize = size(A, [1 2]);
preview = im2uint8(A);
scale = min(1, 4096 / max(imageSize));
if scale < 1, preview = imresize(preview,scale); end
imwrite(preview, fullfile(destination, 'overlay.png'));
maskBoundaries = bwboundaries(converted);
maskOutlines = cellfun(@(boundary) boundary(:,[2 1]), maskBoundaries, 'UniformOutput', false);
% Row arrays retain their shape even for a single vector in JSON.
vectors = num2cell(double([x(:),y(:),u(:),v(:),rawU(:),rawV(:),status(:)]),2);
result = struct('vectors',{vectors}, 'width',imageSize(2), 'height',imageSize(1), ...
    'roi',roirect, 'masks',{maskOutlines}, 'autoApplied',autoApplied);
file = fopen(fullfile(destination, 'trial.json'), 'w');
assert(file >= 0, 'JasmineWhite:Output', 'Unable to write PIVlab results.');
closeFile = onCleanup(@() fclose(file));
fprintf(file, '%s', jsonencode(result));
end
