import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  Box,
  Paper,
  Typography,
  Button,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  Dialog,
  DialogTitle,
  DialogContent,
  DialogActions,
  TextField,
  IconButton,
  Chip,
  Alert,
  Snackbar,
  Grid,
  Card,
  CardContent,
  Tooltip,
  CircularProgress,
  FormControl,
  InputLabel,
  Select,
  MenuItem,
  OutlinedInput,
  Stack,
  InputAdornment,
  Checkbox,
} from '@mui/material';
import {
  Add as AddIcon,
  Edit as EditIcon,
  Delete as DeleteIcon,
  Business as BusinessIcon,
  Phone as PhoneIcon,
  Email as EmailIcon,
  LocationOn as LocationIcon,
  Refresh as RefreshIcon,
  Search as SearchIcon,
  Upload as UploadIcon,
  Download as DownloadIcon,
} from '@mui/icons-material';
import { vendorApi, Vendor } from '../api/vendorApi';
import { 
  BUSINESS_ACTIVITIES, 
  SECTORS, 
  getApplicableScenariosForMultiple,
  validateBusinessActivitySectorCombination 
} from '../utils/scenarioValidation';
import { downloadCSVFile } from '../utils/formatUtils';
import useTableControls from '../hooks/useTableControls';
import SortableTableCell from '../components/common/SortableTableCell';
import TablePaginationControls from '../components/common/TablePaginationControls';
import ConfirmDialog from '../components/common/ConfirmDialog';
import SelectionToolbar from '../components/common/SelectionToolbar';
import useRowSelection from '../hooks/useRowSelection';
import { runBulkDelete, describeBulkDelete } from '../utils/bulkDelete';
import {
  parseImportFile,
  summariseImport,
  ImportError,
  ColumnSpec
} from '../utils/csvImport';
import { bulkImport } from '../api/bulkImportApi';
import ImportResultDialog from '../components/common/ImportResultDialog';
import DuplicatesBanner from '../components/common/DuplicatesBanner';

/** Stable across renders, so the selection hook does not recompute needlessly. */
const VENDOR_ID = (vendor: Vendor) => vendor.vendorId;

/** One row of the import file, before the server validates it. */
interface VendorImportRow extends Record<string, unknown> {
  vendorName: string;
  vendorNTN: string;
  vendorCNIC: string;
  contactPersonName: string;
  vendorAddress: string;
  vendorPhone: string;
  vendorEmail: string;
}

const VENDOR_IMPORT_COLUMNS: ColumnSpec<VendorImportRow>[] = [
  { header: 'VendorName', field: 'vendorName', required: true },
  { header: 'VendorNTN', field: 'vendorNTN', required: true },
  { header: 'VendorCNIC', field: 'vendorCNIC' },
  { header: 'ContactPersonName', field: 'contactPersonName' },
  { header: 'VendorAddress', field: 'vendorAddress', required: true },
  { header: 'VendorPhone', field: 'vendorPhone', required: true },
  { header: 'VendorEmail', field: 'vendorEmail', required: true }
];

interface VendorFormData {
  vendorName: string;
  vendorNTN: string;
  vendorCNIC: string;
  contactPersonName: string;
  vendorAddress: string;
  vendorPhone: string;
  vendorEmail: string;
  businessActivity: string[];
  sector: string[];
}

/** Fields the search box matches against. */
const SEARCH_FIELDS = (vendor: Vendor) => [
  vendor.vendorName,
  vendor.vendorNTN,
  vendor.vendorCNIC,
  vendor.contactPersonName,
  vendor.vendorEmail,
  vendor.vendorPhone
];

// Keys follow the column each header actually renders, which for the first two
// columns is not what their labels say. See the note in CHANGELOG.
const SORT_ACCESSORS: Record<string, (vendor: Vendor) => string | number | null | undefined> = {
  vendorNTN: (vendor) => vendor.vendorNTN,
  vendorCNIC: (vendor) => vendor.vendorCNIC,
  vendorName: (vendor) => vendor.vendorName,
  contactPersonName: (vendor) => vendor.contactPersonName,
  businessActivity: (vendor) => vendor.businessActivity?.join(', '),
  sector: (vendor) => vendor.sector?.join(', ')
};

const Vendors: React.FC = () => {
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [sectorFilter, setSectorFilter] = useState('all');
  const [loading, setLoading] = useState(true);
  const [openDialog, setOpenDialog] = useState(false);
  const [selectedVendor, setSelectedVendor] = useState<Vendor | null>(null);
  const [formData, setFormData] = useState<VendorFormData>({
    vendorName: '',
    vendorNTN: '',
    vendorCNIC: '',
    contactPersonName: '',
    vendorAddress: '',
    vendorPhone: '',
    vendorEmail: '',
    businessActivity: [],
    sector: [],
  });
  const [snackbar, setSnackbar] = useState({
    open: false,
    message: '',
    // 'warning' covers a bulk delete where some rows went and others did not,
    // which is neither a success nor a plain failure.
    severity: 'success' as 'success' | 'error' | 'warning',
  });
  const [submitting, setSubmitting] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [applicableScenarios, setApplicableScenarios] = useState<string[]>([]);

  // Use imported constants for multi-select fields
  const businessActivityOptions = BUSINESS_ACTIVITIES;
  const sectorOptions = SECTORS;

  const showSnackbar = useCallback((message: string, severity: 'success' | 'error' | 'warning') => {
    setSnackbar({ open: true, message, severity });
  }, []);

  const fetchVendors = useCallback(async () => {
    try {
      setLoading(true);
      const response = await vendorApi.getAllVendors();
      if (response.success && response.data) {
        setVendors(Array.isArray(response.data) ? response.data : [response.data]);
      } else {
        showSnackbar(response.error || 'Failed to fetch vendors', 'error');
      }
    } catch (error) {
      console.error('Error fetching vendors:', error);
      showSnackbar('Failed to fetch vendors', 'error');
    } finally {
      setLoading(false);
    }
  }, [showSnackbar]);

  // Fetch vendors on component mount
  useEffect(() => {
    fetchVendors();
  }, [fetchVendors]);

  const handleCloseSnackbar = () => {
    setSnackbar({ ...snackbar, open: false });
  };

  const handleOpenDialog = (vendor?: Vendor) => {
    if (vendor) {
      setSelectedVendor(vendor);
      const businessActivity = vendor.businessActivity || [];
      const sector = vendor.sector || [];
      
      setFormData({
        vendorName: vendor.vendorName,
        vendorNTN: vendor.vendorNTN,
        vendorCNIC: vendor.vendorCNIC || '',
        contactPersonName: vendor.contactPersonName || '',
        vendorAddress: vendor.vendorAddress,
        vendorPhone: vendor.vendorPhone,
        vendorEmail: vendor.vendorEmail,
        businessActivity: businessActivity,
        sector: sector,
      });
      
      // Calculate applicable scenarios for existing vendor
      if (businessActivity.length > 0 && sector.length > 0) {
        getApplicableScenariosForMultiple(businessActivity, sector)
          .then(scenarios => setApplicableScenarios(scenarios))
          .catch(error => {
            console.error('Error fetching applicable scenarios:', error);
            setApplicableScenarios([]);
          });
      } else {
        setApplicableScenarios([]);
      }
    } else {
      setSelectedVendor(null);
      setFormData({
        vendorName: '',
        vendorNTN: '',
        vendorCNIC: '',
        contactPersonName: '',
        vendorAddress: '',
        vendorPhone: '',
        vendorEmail: '',
        businessActivity: [],
        sector: [],
      });
      setApplicableScenarios([]);
    }
    setOpenDialog(true);
  };

  const handleCloseDialog = () => {
    setOpenDialog(false);
    setSelectedVendor(null);
    setFormData({
      vendorName: '',
      vendorNTN: '',
      vendorCNIC: '',
      contactPersonName: '',
      vendorAddress: '',
      vendorPhone: '',
      vendorEmail: '',
      businessActivity: [],
      sector: [],
    });
    setApplicableScenarios([]);
  };

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const { name, value } = e.target;
    setFormData(prev => ({ ...prev, [name]: value }));
  };

  const handleMultiSelectChange = (fieldName: 'businessActivity' | 'sector') => async (event: any) => {
    const value = event.target.value;
    const newFormData = { 
      ...formData, 
      [fieldName]: typeof value === 'string' ? value.split(',') : value 
    };
    setFormData(newFormData);
    
    // Calculate applicable scenarios when both business activity and sector are selected
    if (newFormData.businessActivity.length > 0 && newFormData.sector.length > 0) {
      try {
        const scenarios = await getApplicableScenariosForMultiple(newFormData.businessActivity, newFormData.sector);
        setApplicableScenarios(scenarios);
      } catch (error) {
        console.error('Error fetching applicable scenarios:', error);
        setApplicableScenarios([]);
      }
    } else {
      setApplicableScenarios([]);
    }
  };

  const validateForm = (): boolean => {
    if (!formData.vendorName.trim()) {
      showSnackbar('Vendor name is required', 'error');
      return false;
    }
    if (!formData.vendorNTN.trim()) {
      showSnackbar('Vendor NTN is required', 'error');
      return false;
    }
    if (!formData.vendorAddress.trim()) {
      showSnackbar('Vendor address is required', 'error');
      return false;
    }
    if (!formData.vendorPhone.trim()) {
      showSnackbar('Vendor phone is required', 'error');
      return false;
    }
    if (!formData.vendorEmail.trim()) {
      showSnackbar('Vendor email is required', 'error');
      return false;
    }
    // Basic email validation
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(formData.vendorEmail)) {
      showSnackbar('Please enter a valid email address', 'error');
      return false;
    }
    
    // Validate business activity and sector combination
    if (formData.businessActivity.length > 0 && formData.sector.length > 0) {
      const isValidCombination = validateBusinessActivitySectorCombination(
        formData.businessActivity,
        formData.sector
      );
      if (!isValidCombination) {
        showSnackbar('Invalid Business Activity and Sector combination. Please check the valid combinations.', 'error');
        return false;
      }
    }
    
    return true;
  };

  const handleSubmit = async () => {
    if (!validateForm()) return;

    setSubmitting(true);
    try {
      let response;
      if (selectedVendor) {
        // Update existing vendor
        response = await vendorApi.updateVendor({
          vendorId: selectedVendor.vendorId,
          ...formData,
        });
      } else {
        // Create new vendor
        response = await vendorApi.createVendor(formData);
      }

      if (response.success) {
        showSnackbar(
          selectedVendor ? 'Vendor updated successfully' : 'Vendor created successfully',
          'success'
        );
        handleCloseDialog();
        fetchVendors();
      setDuplicatesToken((n) => n + 1);
      } else {
        showSnackbar(response.error || 'Failed to save vendor', 'error');
      }
    } catch (error) {
      console.error('Error saving vendor:', error);
      showSnackbar('Failed to save vendor', 'error');
    } finally {
      setSubmitting(false);
    }
  };

  // Both the row button and the toolbar route through the same confirmation,
  // so there is no path to a deletion that was not agreed to.
  const confirmDeleteOne = (vendor: Vendor) => setPendingDelete([vendor]);
  const confirmDeleteSelected = () => {
    if (selection.selectedCount > 0) {
      setPendingDelete(selection.selectedRows);
    }
  };

  const runDelete = async () => {
    if (!pendingDelete || pendingDelete.length === 0) {
      return;
    }

    setDeleting(true);
    try {
      const outcome = await runBulkDelete(
        pendingDelete,
        (vendor) => vendorApi.deleteVendor(vendor.vendorId),
        (vendor) => vendor.vendorName || vendor.vendorNTN
      );

      const { message, severity } = describeBulkDelete(outcome, 'vendors', 'vendor');
      showSnackbar(message, severity);

      selection.clear();
      setPendingDelete(null);
      fetchVendors();
      setDuplicatesToken((n) => n + 1);
    } finally {
      setDeleting(false);
    }
  };

  const handleCSVUpload = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    event.target.value = '';

    if (!file.name.toLowerCase().endsWith('.csv')) {
      showSnackbar('Please select a CSV file', 'error');
      return;
    }

    setUploading(true);
    try {
      const { rows, errors } = parseImportFile<VendorImportRow>(
        await file.text(),
        VENDOR_IMPORT_COLUMNS
      );

      if (errors.length > 0) {
        setImportErrors(errors);
        showSnackbar(summariseImport(0, errors, 'vendors', 'vendor').message, 'error');
        return;
      }

      const result = await bulkImport('vendors', rows);

      if (!result.success) {
        setImportErrors(
          result.errors.length > 0
            ? result.errors
            : [{ row: 0, field: '', message: result.message }]
        );
        showSnackbar(result.message, 'error');
        return;
      }

      showSnackbar(
        summariseImport(result.imported, [], 'vendors', 'vendor').message,
        'success'
      );
      fetchVendors();
      setDuplicatesToken((n) => n + 1);
    } catch (error) {
      showSnackbar(
        error instanceof Error ? error.message : 'Failed to read the CSV file',
        'error'
      );
    } finally {
      setUploading(false);
    }
  };

  const handleCSVDownload = () => {
    if (vendors.length === 0) {
      showSnackbar('No vendor data to export', 'error');
      return;
    }

    downloadCSVFile(
      `vendors_${new Date().toISOString().split('T')[0]}.csv`,
      [
        ['VendorName', 'VendorNTN', 'VendorCNIC', 'ContactPersonName', 'VendorAddress', 'VendorPhone', 'VendorEmail', 'BusinessActivity', 'Sector', 'IsActive', 'CreatedAt'],
        ...vendors.map(vendor => [
          vendor.vendorName,
          vendor.vendorNTN,
          vendor.vendorCNIC || '',
          vendor.contactPersonName || '',
          vendor.vendorAddress,
          vendor.vendorPhone,
          vendor.vendorEmail || '',
          vendor.businessActivity?.join(';') || '',
          vendor.sector?.join(';') || '',
          vendor.isActive ? 'Active' : 'Inactive',
          vendor.createdAt ? new Date(vendor.createdAt).toLocaleDateString() : 'N/A'
        ])
      ]
    );
    
    showSnackbar('Vendor data exported successfully', 'success');
  };

  const handleTemplateDownload = () => {
    downloadCSVFile(
      'vendors_import_template.csv',
      [
        ['VendorName', 'VendorNTN', 'VendorCNIC', 'ContactPersonName', 'VendorAddress', 'VendorPhone', 'VendorEmail'],
        [
          'Sample Vendor',
          '1234567',
          '4210112345671',
          'Ahmed Raza',
          'Karachi',
          '03001234567',
          'vendor@example.com'
        ],
      ]
    );

    showSnackbar('Vendor CSV template downloaded successfully', 'success');
  };

  // Sector is stored per vendor as an array, so the filter list is whatever
  // sectors the current vendors actually carry, not the full master list.
  const sectorFilterOptions = useMemo(
    () =>
      Array.from(new Set(vendors.flatMap((vendor) => vendor.sector ?? []).filter(Boolean))).sort(
        (a, b) => a.localeCompare(b)
      ),
    [vendors]
  );

  const filteredVendors = useMemo(
    () =>
      sectorFilter === 'all'
        ? vendors
        : vendors.filter((vendor) => vendor.sector?.includes(sectorFilter)),
    [vendors, sectorFilter]
  );

  const controls = useTableControls<Vendor>({
    rows: filteredVendors,
    searchFields: SEARCH_FIELDS,
    sortAccessors: SORT_ACCESSORS,
    initialSortKey: 'vendorName'
  });

  const selection = useRowSelection<Vendor>({
    rows: controls.rows,
    pageRows: controls.pageRows,
    getId: VENDOR_ID
  });

  // Holds what is pending confirmation. Null means no dialog is open, which is
  // also the only state in which nothing can be deleted.
  const [pendingDelete, setPendingDelete] = useState<Vendor[] | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [importErrors, setImportErrors] = useState<ImportError[]>([]);
  // Bumped after anything that could change the duplicate picture, so the
  // banner re-checks without reloading the page.
  const [duplicatesToken, setDuplicatesToken] = useState(0);

  if (loading) {
    return (
      <Box display="flex" justifyContent="center" alignItems="center" minHeight="400px">
        <CircularProgress />
      </Box>
    );
  }

  return (
    <Box sx={{ p: 3 }}>
      {/* Header */}
      <Box sx={{ mb: 3, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <Typography variant="h4" component="h1" sx={{ fontWeight: 'bold' }}>
          Vendor Management
        </Typography>
        <Button
          variant="contained"
          startIcon={<AddIcon />}
          onClick={() => handleOpenDialog()}
          sx={{ borderRadius: 2 }}
        >
          Add Vendor
        </Button>
      </Box>

      {/* Summary Cards */}
      <Grid container spacing={3} sx={{ mb: 3 }}>
        <Grid size={{ xs: 12, sm: 6, md: 3 }}>
          <Card>
            <CardContent>
              <Box sx={{ display: 'flex', alignItems: 'center' }}>
                <BusinessIcon sx={{ fontSize: 40, color: 'primary.main', mr: 2 }} />
                <Box>
                  <Typography variant="h4" component="div">
                    {vendors.length}
                  </Typography>
                  <Typography color="text.secondary">
                    Total Vendors
                  </Typography>
                </Box>
              </Box>
            </CardContent>
          </Card>
        </Grid>
        <Grid size={{ xs: 12, sm: 6, md: 3 }}>
          <Card>
            <CardContent>
              <Box sx={{ display: 'flex', alignItems: 'center' }}>
                <BusinessIcon sx={{ fontSize: 40, color: 'success.main', mr: 2 }} />
                <Box>
                  <Typography variant="h4" component="div">
                    {vendors.filter(v => v.isActive).length}
                  </Typography>
                  <Typography color="text.secondary">
                    Active Vendors
                  </Typography>
                </Box>
              </Box>
            </CardContent>
          </Card>
        </Grid>
      </Grid>

      {/* Vendors Table */}
      <Paper sx={{ borderRadius: 2, overflow: 'hidden' }}>
        <Box sx={{ p: 2, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <Typography variant="h6">Vendor List</Typography>
          <Box sx={{ display: 'flex', gap: 1 }}>
            <Button
              variant="outlined"
              startIcon={<RefreshIcon />}
              onClick={fetchVendors}
              disabled={loading}
              sx={{ borderRadius: 2 }}
            >
              Refresh
            </Button>
            <input
              accept=".csv"
              style={{ display: 'none' }}
              id="csv-upload-vendors"
              type="file"
              onChange={handleCSVUpload}
              disabled={uploading}
            />
            <label htmlFor="csv-upload-vendors">
              <Button
                variant="outlined"
                component="span"
                startIcon={uploading ? <CircularProgress size={20} /> : <UploadIcon />}
                disabled={uploading}
                sx={{ borderRadius: 2 }}
              >
                {uploading ? 'Uploading...' : 'Import CSV'}
              </Button>
            </label>
            <Button
              variant="outlined"
              startIcon={<DownloadIcon />}
              onClick={handleTemplateDownload}
              sx={{ borderRadius: 2 }}
            >
              Download Template (CSV)
            </Button>
            <Button
              variant="outlined"
              startIcon={<DownloadIcon />}
              onClick={handleCSVDownload}
              disabled={vendors.length === 0}
              sx={{ borderRadius: 2 }}
            >
              Export CSV
            </Button>
          </Box>
        </Box>
        
        <Stack
          direction={{ xs: 'column', md: 'row' }}
          spacing={2}
          sx={{ mb: 2 }}
          alignItems={{ xs: 'stretch', md: 'center' }}
        >
          <TextField
            size="small"
            label="Search vendors"
            placeholder="Name, NTN, CNIC or contact"
            value={controls.search}
            onChange={(e) => controls.setSearch(e.target.value)}
            sx={{ minWidth: 280 }}
            InputProps={{
              startAdornment: (
                <InputAdornment position="start">
                  <SearchIcon fontSize="small" color="action" />
                </InputAdornment>
              )
            }}
          />
          <TextField
            select
            size="small"
            label="Sector"
            value={sectorFilter}
            onChange={(e) => setSectorFilter(e.target.value)}
            sx={{ minWidth: 200 }}
          >
            <MenuItem value="all">All sectors</MenuItem>
            {sectorFilterOptions.map((sector) => (
              <MenuItem key={sector} value={sector}>
                {sector}
              </MenuItem>
            ))}
          </TextField>

          <Box sx={{ flexGrow: 1 }} />

          <Typography variant="body2" color="text.secondary">
            {controls.rows.length} of {vendors.length} vendors
          </Typography>
        </Stack>

        <DuplicatesBanner
          target="vendors"
          noun="vendors"
          keyDescription="NTN"
          refreshToken={duplicatesToken}
        />

        <SelectionToolbar
          selectedCount={selection.selectedCount}
          noun="vendors"
          nounSingular="vendor"
          onDelete={confirmDeleteSelected}
          onClear={selection.clear}
          disabled={deleting}
        />

        <TableContainer>
          <Table>
            <TableHead sx={{ backgroundColor: 'grey.50' }}>
              <TableRow>
                <TableCell padding="checkbox">
                  <Checkbox
                    color="primary"
                    checked={selection.pageState === 'all'}
                    indeterminate={selection.pageState === 'some'}
                    onChange={selection.togglePage}
                    disabled={controls.pageRows.length === 0}
                    inputProps={{ 'aria-label': 'Select all vendors on this page' }}
                  />
                </TableCell>
                <SortableTableCell columnKey="vendorNTN" label="CNIC/NTN" sort={controls} />
                <SortableTableCell columnKey="vendorCNIC" label="Registration No." sort={controls} />
                <SortableTableCell columnKey="vendorName" label="Vendor Name" sort={controls} />
                <SortableTableCell columnKey="contactPersonName" label="Contact Person" sort={controls} />
                <SortableTableCell columnKey="businessActivity" label="Business Activity" sort={controls} />
                <SortableTableCell columnKey="sector" label="Sector" sort={controls} />
                <TableCell align="center" sx={{ fontWeight: 'bold' }}>Actions</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {controls.pageRows.map((vendor) => (
                <TableRow
                  key={vendor.vendorId}
                  hover
                  selected={selection.isSelected(vendor.vendorId)}
                >
                  <TableCell padding="checkbox">
                    <Checkbox
                      color="primary"
                      checked={selection.isSelected(vendor.vendorId)}
                      onChange={() => selection.toggle(vendor.vendorId)}
                      inputProps={{ 'aria-label': `Select ${vendor.vendorName || vendor.vendorNTN}` }}
                    />
                  </TableCell>
                  <TableCell>{vendor.vendorNTN}</TableCell>
                  <TableCell>{vendor.vendorCNIC || 'N/A'}</TableCell>
                  <TableCell>{vendor.vendorName}</TableCell>
                  <TableCell>{vendor.contactPersonName || 'N/A'}</TableCell>
                  <TableCell>
                    <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5 }}>
                      {vendor.businessActivity?.map((activity) => (
                        <Chip key={activity} label={activity} size="small" />
                      )) || 'N/A'}
                    </Box>
                  </TableCell>
                  <TableCell>
                    <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5 }}>
                      {vendor.sector?.map((sector) => (
                        <Chip key={sector} label={sector} size="small" />
                      )) || 'N/A'}
                    </Box>
                  </TableCell>
                  <TableCell align="center">
                    <Tooltip title="Edit Vendor">
                      <IconButton
                        size="small"
                        onClick={() => handleOpenDialog(vendor)}
                        sx={{ mr: 1 }}
                      >
                        <EditIcon />
                      </IconButton>
                    </Tooltip>
                    <Tooltip title="Delete Vendor">
                      <IconButton
                        size="small"
                        onClick={() => confirmDeleteOne(vendor)}
                        color="error"
                      >
                        <DeleteIcon />
                      </IconButton>
                    </Tooltip>
                  </TableCell>
                </TableRow>
              ))}
              {vendors.length === 0 && (
                <TableRow>
                  <TableCell colSpan={8} align="center" sx={{ py: 4 }}>
                    <Typography variant="body1" color="text.secondary">
                      No vendors found. Click "Add Vendor" to create your first vendor.
                    </Typography>
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </TableContainer>
        <TablePaginationControls pagination={controls} />
      </Paper>

      {/* Add/Edit Vendor Dialog */}
      <Dialog open={openDialog} onClose={handleCloseDialog} maxWidth="md" fullWidth>
        <DialogTitle>
          {selectedVendor ? 'Edit Vendor' : 'Add New Vendor'}
        </DialogTitle>
        <DialogContent>
          <Grid container spacing={2} sx={{ mt: 1 }}>
              <Grid size={{ xs: 12, sm: 6 }}>
              <TextField
                name="vendorCNIC"
                label="CNIC Number"
                value={formData.vendorCNIC}
                onChange={handleInputChange}
                fullWidth
                placeholder="e.g., 12345-1234567-1"
              />
            </Grid>
            <Grid size={{ xs: 12, sm: 6 }}>
              <TextField
                name="vendorNTN"
                label="NTN Number"
                value={formData.vendorNTN}
                onChange={handleInputChange}
                fullWidth
                required
              />
            </Grid>
            <Grid size={{ xs: 12, sm: 6 }}>
              <TextField
                name="vendorName"
                label="Vendor Name"
                value={formData.vendorName}
                onChange={handleInputChange}
                fullWidth
                required
                InputProps={{
                  startAdornment: <BusinessIcon sx={{ mr: 1, color: 'action.active' }} />,
                }}
              />
            </Grid>
            
          
            <Grid size={{ xs: 12, sm: 6 }}>
              <TextField
                name="contactPersonName"
                label="Contact Person Name"
                value={formData.contactPersonName}
                onChange={handleInputChange}
                fullWidth
                placeholder="e.g., John Doe"
              />
            </Grid>
           
            <Grid size={{ xs: 12, sm: 6 }}>
              <TextField
                name="vendorPhone"
                label="Phone Number"
                value={formData.vendorPhone}
                onChange={handleInputChange}
                fullWidth
                required
                InputProps={{
                  startAdornment: <PhoneIcon sx={{ mr: 1, color: 'action.active' }} />,
                }}
              />
            </Grid>
            <Grid size={{ xs: 12, sm: 6 }}>
              <TextField
                name="vendorEmail"
                label="Email Address"
                type="email"
                value={formData.vendorEmail}
                onChange={handleInputChange}
                fullWidth
                required
                InputProps={{
                  startAdornment: <EmailIcon sx={{ mr: 1, color: 'action.active' }} />,
                }}
              />
            </Grid>
             <Grid size={{ xs: 12 }}>
              <TextField
                name="vendorAddress"
                label="Address"
                value={formData.vendorAddress}
                onChange={handleInputChange}
                fullWidth
                required
                multiline
                rows={2}
                inputProps={{ 'data-allow-slash': 'true' }}
                InputProps={{
                  startAdornment: <LocationIcon sx={{ mr: 1, color: 'action.active', alignSelf: 'flex-start', mt: 1 }} />,
                }}
              />
            </Grid>
            
            <Grid size={{ xs: 12, sm: 6 }}>
              <FormControl fullWidth>
                <InputLabel>Business Activity</InputLabel>
                <Select
                  multiple
                  value={formData.businessActivity}
                  onChange={handleMultiSelectChange('businessActivity')}
                  input={<OutlinedInput label="Business Activity" />}
                  renderValue={(selected) => (
                    <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5 }}>
                      {selected.map((value) => (
                        <Chip key={value} label={value} size="small" />
                      ))}
                    </Box>
                  )}
                >
                  {businessActivityOptions.map((option) => (
                    <MenuItem key={option} value={option}>
                      {option}
                    </MenuItem>
                  ))}
                </Select>
              </FormControl>
            </Grid>
            
            <Grid size={{ xs: 12, sm: 6 }}>
              <FormControl fullWidth>
                <InputLabel>Sector</InputLabel>
                <Select
                  multiple
                  value={formData.sector}
                  onChange={handleMultiSelectChange('sector')}
                  input={<OutlinedInput label="Sector" />}
                  renderValue={(selected) => (
                    <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5 }}>
                      {selected.map((value) => (
                        <Chip key={value} label={value} size="small" />
                      ))}
                    </Box>
                  )}
                >
                  {sectorOptions.map((option) => (
                    <MenuItem key={option} value={option}>
                      {option}
                    </MenuItem>
                  ))}
                </Select>
              </FormControl>
            </Grid>
            
            {/* Applicable Scenarios Display */}
            {applicableScenarios.length > 0 && (
              <Grid size={{ xs: 12 }} sx={{ mt: 2 }}>
                <Box sx={{ p: 2, bgcolor: 'grey.50', borderRadius: 1 }}>
                  <Typography variant="subtitle2" sx={{ mb: 1, fontWeight: 600 }}>
                    Applicable FBR Scenarios:
                  </Typography>
                  <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1 }}>
                    {applicableScenarios.map((scenario) => (
                      <Chip
                        key={scenario}
                        label={scenario}
                        size="small"
                        color="primary"
                        variant="outlined"
                      />
                    ))}
                  </Box>
                  <Typography variant="caption" color="text.secondary" sx={{ mt: 1, display: 'block' }}>
                    These scenarios are automatically determined based on your selected Business Activity and Sector.
                  </Typography>
                </Box>
              </Grid>
            )}
          </Grid>
        </DialogContent>
        <DialogActions sx={{ p: 3 }}>
          <Button onClick={handleCloseDialog} disabled={submitting}>
            Cancel
          </Button>
          <Button
            onClick={handleSubmit}
            variant="contained"
            disabled={submitting}
            startIcon={submitting ? <CircularProgress size={20} /> : null}
          >
            {submitting ? 'Saving...' : selectedVendor ? 'Update' : 'Create'}
          </Button>
        </DialogActions>
      </Dialog>

      <ImportResultDialog
        open={importErrors.length > 0}
        noun="vendors"
        errors={importErrors}
        onClose={() => setImportErrors([])}
      />

      {/* /api/vendors deactivates rather than deletes (IsActive = 0), so the
          wording says so: nothing already recorded against the vendor is lost. */}
      <ConfirmDialog
        open={pendingDelete !== null}
        title={
          pendingDelete && pendingDelete.length > 1
            ? `Delete ${pendingDelete.length} vendors?`
            : 'Delete this vendor?'
        }
        message={
          pendingDelete && pendingDelete.length > 1
            ? 'These vendors will be removed from the list:'
            : 'This vendor will be removed from the list:'
        }
        names={(pendingDelete || []).map(
          (vendor) => `${vendor.vendorName} — ${vendor.vendorNTN}`
        )}
        warning="Past purchases recorded against the vendor are kept. The vendor is deactivated, not erased, but it will no longer be selectable."
        confirmLabel={deleting ? 'Deleting...' : 'Delete'}
        destructive
        busy={deleting}
        onConfirm={runDelete}
        onCancel={() => setPendingDelete(null)}
      />

      {/* Snackbar for notifications */}
      <Snackbar
        open={snackbar.open}
        autoHideDuration={6000}
        onClose={handleCloseSnackbar}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
      >
        <Alert
          onClose={handleCloseSnackbar}
          severity={snackbar.severity}
          sx={{ width: '100%' }}
        >
          {snackbar.message}
        </Alert>
      </Snackbar>
    </Box>
  );
};

export default Vendors;
