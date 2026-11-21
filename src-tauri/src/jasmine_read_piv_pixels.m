function frame = jasmine_read_piv_pixels(path)
types = {'uint8','uint16','single','double'};
file = fopen(path,'r','ieee-le');
assert(file >= 0,'JasmineWhite:Input','Prepared pixels are missing: %s',path);
closeFile = onCleanup(@() fclose(file)); %#ok<NASGU>
header = fread(file,3,'uint32')';
assert(numel(header) == 3 && all(header > 0) && header(3) <= numel(types), ...
    'JasmineWhite:Input','Invalid prepared frame header.');
[pixels,count] = fread(file,prod(header(1:2)),['*' types{header(3)}]);
assert(count == prod(header(1:2)) && isempty(fread(file,1,'uint8')), ...
    'JasmineWhite:Input','Incomplete prepared frame.');
frame = reshape(pixels,header(2),header(1)).';
end
