function paused = jasmine_session_results(path, directory, x, y, pairCount, filtered, shouldPause)
% Fill a native v7.3 PIVlab resultslist without retaining a series in memory.
assert(ismatrix(x) && ~isempty(x) && isequal(size(x),size(y)), ...
    'jasmine:SessionGrid','Invalid PIVlab session grid.');
[rows,columns] = size(x);
defaults = 'H5P_DEFAULT';
file = H5F.open(path,'H5F_ACC_RDWR',defaults);
closeFile = onCleanup(@() H5F.close(file)); %#ok<NASGU>
results = H5D.open(file,'/resultslist');
closeResults = onCleanup(@() H5D.close(results)); %#ok<NASGU>
resultsSpace = H5D.get_space(results);
closeResultsSpace = onCleanup(@() H5S.close(resultsSpace)); %#ok<NASGU>
[~,dimensions] = H5S.get_simple_extent_dims(resultsSpace);
assert(isequal(dimensions,[pairCount,15]), ...
    'jasmine:SessionLayout','Invalid PIVlab resultslist dimensions.');

columnSpace = H5S.create_simple(2,[1,15],[]);
closeColumnSpace = onCleanup(@() H5S.close(columnSpace)); %#ok<NASGU>
matrixSpace = H5S.create_simple(2,[columns,rows],[]);
closeMatrixSpace = onCleanup(@() H5S.close(matrixSpace)); %#ok<NASGU>
matrixProperties = H5P.create('H5P_DATASET_CREATE');
closeMatrixProperties = onCleanup(@() H5P.close(matrixProperties)); %#ok<NASGU>
if H5Z.filter_avail('H5Z_FILTER_SHUFFLE') && H5Z.filter_avail('H5Z_FILTER_DEFLATE')
    H5P.set_chunk(matrixProperties,[columns,rows]);
    H5P.set_shuffle(matrixProperties);
    H5P.set_deflate(matrixProperties,1);
end
gridX = matrix_reference(file,matrixSpace,matrixProperties,'jasmine_grid_x',double(x),'H5T_IEEE_F64LE');
gridY = matrix_reference(file,matrixSpace,matrixProperties,'jasmine_grid_y',double(y),'H5T_IEEE_F64LE');
referenceType = 'H5T_STD_REF_OBJ';

for pair = 1:pairCount
    if shouldPause()
        paused = true;
        return
    end
    H5S.select_hyperslab(resultsSpace,'H5S_SELECT_SET',[pair-1,0],[],[],[1,15]);
    references = H5D.read(results,referenceType,columnSpace,resultsSpace,defaults);
    if isequal(references(:,1),gridX)
        continue
    end

    raw = read_fields(directory,'fft',pair,rows,columns,7);
    references(:,1) = gridX;
    references(:,2) = gridY;
    rawRows = [3,4,5,13,14];
    for field = 1:numel(rawRows)
        write_cell(rawRows(field),raw(:,field));
    end
    write_cell(12,raw(:,6));
    write_cell(15,raw(:,7));
    if filtered
        dat = read_fields(directory,'dat',pair,rows,columns,4);
        finalTypes = read_fields(directory,'filtered-type',pair,rows,columns,1);
        write_cell(7,dat(:,1));
        write_cell(8,dat(:,2));
        write_cell(9,finalTypes);
    end
    % Keep the original MATLAB empty references for the untouched rows.
    H5D.write(results,'H5ML_DEFAULT',columnSpace,resultsSpace,defaults,references);
end
paused = shouldPause();

    function write_cell(row, values)
        name = sprintf('jasmine_p%08d_r%02d',pair,row);
        matrix = reshape(values,columns,rows).';
        references(:,row) = matrix_reference(file,matrixSpace,matrixProperties,name,matrix,'H5T_IEEE_F32LE');
    end
end

function fields = read_fields(directory,prefix,pair,rows,columns,numFields)
path = fullfile(directory,sprintf('%s-%08d.bin',prefix,pair));
[file,message] = fopen(path,'r','ieee-le');
assert(file >= 0,'jasmine:SessionInput','Unable to read %s: %s',path,message);
closeFile = onCleanup(@() fclose(file)); %#ok<NASGU>
points = rows*columns;
[fields,count] = fread(file,[points,numFields],'*single');
extra = fread(file,1,'*uint8');
assert(count == points*numFields && isempty(extra), ...
    'jasmine:SessionInput','Invalid field data in %s.',path);
end

function reference = matrix_reference(file,space,properties,name,matrix,datatype)
defaults = 'H5P_DEFAULT';
path = ['/#refs#/',name];
if H5L.exists(file,path,defaults)
    dataset = H5D.open(file,path);
else
    dataset = H5D.create(file,path,datatype,space,properties);
end
closeDataset = onCleanup(@() H5D.close(dataset)); %#ok<NASGU>
H5D.write(dataset,'H5ML_DEFAULT','H5S_ALL','H5S_ALL',defaults,matrix);

if H5A.get_num_attrs(dataset) == 0
    matlabClass = class(matrix);
    attributeType = H5T.copy('H5T_C_S1');
    closeType = onCleanup(@() H5T.close(attributeType)); %#ok<NASGU>
    H5T.set_size(attributeType,length(matlabClass));
    attributeSpace = H5S.create('H5S_SCALAR');
    closeSpace = onCleanup(@() H5S.close(attributeSpace)); %#ok<NASGU>
    attribute = H5A.create(dataset,'MATLAB_class',attributeType,attributeSpace,defaults);
    closeAttribute = onCleanup(@() H5A.close(attribute)); %#ok<NASGU>
    H5A.write(attribute,attributeType,matlabClass);
end
reference = H5R.create(file,path,'H5R_OBJECT',-1);
reference = reference(:);
end
