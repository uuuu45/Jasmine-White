function [x,y,u,v,rawU,rawV,status,autoApplied,correlation,uncertainty,native] = ...
    jasmine_vector_field(A,B,~,roirect,converted,options,report)
if nargin < 7, report = @(~,~) []; end
stages = jasmine_vector_stages();
[x,y,rawU,rawV,type,u2,v2,correlation,uncertainty] = stages.fft(A,B,roirect,converted,options);
report('analysis',false);
[applyValidation,autoApplied,figureCleanup] = stages.validation(x,y,rawU,rawV,type,u2,v2,correlation,options); %#ok<NASGU>
velocityEnabled = options.velocityAuto || options.localMedian || options.interpolate;
imageEnabled = options.correlation == 1;
if velocityEnabled || ~imageEnabled
    [u,v,status,filteredType] = applyValidation(false);
end
report('velocityValidation',~velocityEnabled);
if imageEnabled
    [u,v,status,filteredType] = applyValidation(true);
end
report('imageValidation',~imageEnabled);
native = {type,u2,v2,filteredType};
end
