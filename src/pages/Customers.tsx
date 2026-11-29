import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  Box,
  Paper,
  Typography,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  Button,
  TextField,
  Dialog,
  DialogTitle,
  DialogContent,
  DialogActions,
  IconButton,
  Chip,
  Card,
  CardContent,
  Alert,
  Snackbar,
  FormControl,
  InputLabel,
  Select,
  MenuItem,
  CircularProgress,
  OutlinedInput,
  Stack,
  InputAdornment,
  Checkbox,
} from '@mui/material';
import Grid from '@mui/material/Grid';
import {
  Add as AddIcon,
  Edit as EditIcon,
  Delete as DeleteIcon,
  Person as PersonIcon,
  Business as BusinessIcon,
  Group as GroupIcon,
  Upload as UploadIcon,
  Download as DownloadIcon,
  Refresh as RefreshIcon,
  Search as SearchIcon,
} from '@mui/icons-material';
import { customerApi, Customer, CreateCustomerRequest, UpdateCustomerRequest } from '../api/customerApi';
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
import { 
  BUSINESS_ACTIVITIES, 
  SECTORS, 
  getApplicableScenariosForMultiple
} from '../utils/scenarioValidation';

/** Stable across renders, so the selection hook does not recompute needlessly. */
const CUSTOMER_ID = (customer: Customer) => customer.id;

/** One row of the import file, before the server validates it. */
interface CustomerImportRow extends Record<string, unknown> {
  buyerNTNCNIC: string;
  buyerNIC: string;
  buyerNTN: string;
  buyerBusinessName: string;
  buyerProvince: string;
  buyerAddress: string;
  buyerRegistrationType: string;
  buyerRegistrationNo: string;
  buyerEmail: string;
  buyerCellphone: string;
  contactPersonName: string;
}

const CUSTOMER_IMPORT_COLUMNS: ColumnSpec<CustomerImportRow>[] = [
  { header: 'BuyerNTNCNIC', field: 'buyerNTNCNIC', required: true },
  { header: 'BuyerNIC', field: 'buyerNIC' },
  { header: 'BuyerNTN', field: 'buyerNTN' },
  { header: 'BuyerBusinessName', field: 'buyerBusinessName', required: true },
  { header: 'BuyerProvince', field: 'buyerProvince', required: true },
  { header: 'BuyerAddress', field: 'buyerAddress', required: true },
  { header: 'BuyerRegistrationType', field: 'buyerRegistrationType', required: true },
  { header: 'BuyerRegistrationNo', field: 'buyerRegistrationNo' },
  { header: 'BuyerEmail', field: 'buyerEmail' },
  { header: 'BuyerCellphone', field: 'buyerCellphone' },
  { header: 'ContactPersonName', field: 'contactPersonName' }
];

interface CustomerFormData {
  buyerNTNCNIC: string;
  buyerNIC: string;
  buyerNTN: string;
  buyerBusinessName: string;
  buyerProvince: string;
  buyerAddress: string;
  buyerRegistrationType: string;
  buyerRegistrationNo: string;
  buyerEmail: string;
  buyerCellphone: string;
  contactPersonName: string;
  businessActivity: string[];
  sector: string[];
}

/** Fields the search box matches against. */
const SEARCH_FIELDS = (customer: Customer) => [
  customer.buyerBusinessName,
  customer.buyerNTNCNIC,
  customer.buyerNIC,
  customer.buyerNTN,
  customer.buyerRegistrationNo,
  customer.contactPersonName,
  customer.buyerEmail,
  customer.buyerCellphone
];

const SORT_ACCESSORS: Record<string, (customer: Customer) => string | number | null | undefined> = {
  buyerNTNCNIC: (customer) => customer.buyerNTNCNIC,
  buyerNIC: (customer) => customer.buyerNIC,
  buyerNTN: (customer) => customer.buyerNTN,
  buyerRegistrationNo: (customer) => customer.buyerRegistrationNo,
  buyerBusinessName: (customer) => customer.buyerBusinessName,
  contactPersonName: (customer) => customer.contactPersonName,
  businessActivity: (customer) => customer.businessActivity?.join(', '),
  sector: (customer) => customer.sector?.join(', ')
};

const Customers: React.FC = () => {
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [registrationTypeFilter, setRegistrationTypeFilter] = useState('all');
  const [loading, setLoading] = useState(true);
  const [openDialog, setOpenDialog] = useState(false);
  const [selectedCustomer, setSelectedCustomer] = useState<Customer | null>(null);
  const [formData, setFormData] = useState<CustomerFormData>({
    buyerNTNCNIC: '',
    buyerNIC: '',
    buyerNTN: '',
    buyerBusinessName: '',
    buyerProvince: '',
    buyerAddress: '',
    buyerRegistrationType: '',
    buyerRegistrationNo: '',
    buyerEmail: '',
    buyerCellphone: '',
    contactPersonName: '',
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
  const [uploading, setUploading] = useState(false);

  const provinces = ['Punjab', 'Sindh', 'KPK', 'Balochistan', 'Gilgit-Baltistan', 'AJK'];
  const registrationTypes = ['Registered', 'Unregistered'];
  
  // Use business activities and sectors from scenario mapping
  const businessActivityOptions = BUSINESS_ACTIVITIES;
  const sectorOptions = SECTORS;
  
  // State for applicable scenarios
  const [applicableScenarios, setApplicableScenarios] = useState<string[]>([]);

  const showSnackbar = useCallback((message: string, severity: 'success' | 'error' | 'warning') => {
    setSnackbar({ open: true, message, severity });
  }, []);

  const fetchCustomers = useCallback(async () => {
    setLoading(true);
    try {
      const response = await customerApi.getAllCustomers();
      if (response.success && response.data) {
        setCustomers(response.data);
      } else {
        showSnackbar('Failed to fetch customers', 'error');
      }
    } catch (error) {
      showSnackbar('Error fetching customers', 'error');
    } finally {
      setLoading(false);
    }
  }, [showSnackbar]);

  // Fetch customers on component mount
  useEffect(() => {
    fetchCustomers();
  }, [fetchCustomers]);
  
  const handleMultiSelectChange = (fieldName: 'businessActivity' | 'sector') => async (event: any) => {
    const value = event.target.value;
    const newFormData = { 
      ...formData, 
      [fieldName]: typeof value === 'string' ? value.split(',') : value 
    };
    setFormData(newFormData);
    
    // Update applicable scenarios when business activity or sector changes
    if (newFormData.businessActivity.length > 0 && newFormData.sector.length > 0) {
      try {
        const scenarios = await getApplicableScenariosForMultiple(
          newFormData.businessActivity,
          newFormData.sector
        );
        setApplicableScenarios(scenarios);
      } catch (error) {
        console.error('Error fetching applicable scenarios:', error);
        setApplicableScenarios([]);
      }
    } else {
      setApplicableScenarios([]);
    }
  };

  const handleCloseSnackbar = () => {
    setSnackbar({ ...snackbar, open: false });
  };

  const handleAddCustomer = () => {
    setSelectedCustomer(null);
    setFormData({
      buyerNTNCNIC: '',
      buyerNIC: '',
      buyerNTN: '',
      buyerBusinessName: '',
      buyerProvince: '',
      buyerAddress: '',
      buyerRegistrationType: '',
      buyerRegistrationNo: '',
      buyerEmail: '',
      buyerCellphone: '',
      contactPersonName: '',
      businessActivity: [],
      sector: [],
    });
    setApplicableScenarios([]);
    setOpenDialog(true);
  };

  const handleEditCustomer = (customer: Customer) => {
    setSelectedCustomer(customer);
    const businessActivity = customer.businessActivity || [];
    const sector = customer.sector || [];
    
    setFormData({
      buyerNTNCNIC: customer.buyerNTNCNIC,
      buyerNIC: customer.buyerNIC || '',
      buyerNTN: customer.buyerNTN || '',
      buyerBusinessName: customer.buyerBusinessName,
      buyerProvince: customer.buyerProvince,
      buyerAddress: customer.buyerAddress,
      buyerRegistrationType: customer.buyerRegistrationType,
      buyerRegistrationNo: customer.buyerRegistrationNo,
      buyerEmail: customer.buyerEmail,
      buyerCellphone: customer.buyerCellphone,
      contactPersonName: customer.contactPersonName || '',
      businessActivity: businessActivity,
      sector: sector,
    });
    
    // Calculate applicable scenarios for existing customer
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
    
    setOpenDialog(true);
  };

  // This page previously deleted on a single click with no confirmation at all.
  // Both the row button and the toolbar now route through the same dialog, so
  // there is no path to a deletion that was not agreed to.
  const confirmDeleteOne = (customer: Customer) => setPendingDelete([customer]);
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
        (customer) => customerApi.deleteCustomer(customer.id),
        (customer) => customer.buyerBusinessName || customer.buyerNTNCNIC
      );

      const { message, severity } = describeBulkDelete(outcome, 'customers', 'customer');
      showSnackbar(message, severity);

      // Only the rows that actually went are dropped from local state, so a
      // failed deletion leaves its row visible instead of vanishing from the
      // list while still existing on the server.
      if (outcome.deletedRows.length > 0) {
        const removed = new Set(outcome.deletedRows.map((customer) => customer.id));
        setCustomers((previous) => previous.filter((customer) => !removed.has(customer.id)));
        // This page prunes local state rather than refetching, so the banner
        // has to be told that the duplicate picture may have changed.
        setDuplicatesToken((n) => n + 1);
      }

      selection.clear();
      setPendingDelete(null);
    } finally {
      setDeleting(false);
    }
  };

  const handleSubmit = async () => {
    try {
      if (selectedCustomer) {
        // Update existing customer
        const updateData: UpdateCustomerRequest = {
          id: selectedCustomer.id,
          ...formData,
        };
        const response = await customerApi.updateCustomer(updateData);
        if (response.success && response.data) {
          setCustomers(customers.map(customer => 
            customer.id === selectedCustomer.id ? response.data! : customer
          ));
          showSnackbar('Customer updated successfully', 'success');
        } else {
          showSnackbar(response.message || 'Failed to update customer', 'error');
        }
      } else {
        // Add new customer
        const createData: CreateCustomerRequest = formData;
        const response = await customerApi.createCustomer(createData);
        if (response.success && response.data) {
          setCustomers([...customers, response.data]);
          showSnackbar('Customer created successfully', 'success');
        } else {
          showSnackbar(response.message || 'Failed to create customer', 'error');
        }
      }
      setOpenDialog(false);
    } catch (error) {
      showSnackbar('Error saving customer', 'error');
    }
  };

  const handleCloseDialog = () => {
    setOpenDialog(false);
    setSelectedCustomer(null);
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
      const { rows, errors } = parseImportFile<CustomerImportRow>(
        await file.text(),
        CUSTOMER_IMPORT_COLUMNS
      );

      if (errors.length > 0) {
        setImportErrors(errors);
        showSnackbar(summariseImport(0, errors, 'customers', 'customer').message, 'error');
        return;
      }

      const result = await bulkImport('customers', rows);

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
        summariseImport(result.imported, [], 'customers', 'customer').message,
        'success'
      );
      fetchCustomers();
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
    if (customers.length === 0) {
      showSnackbar('No customer data to export', 'error');
      return;
    }

    downloadCSVFile(
      `customers_${new Date().toISOString().split('T')[0]}.csv`,
      [
        ['BuyerNTNCNIC', 'BuyerNIC', 'BuyerNTN', 'BuyerBusinessName', 'BuyerProvince', 'BuyerAddress', 'BuyerRegistrationType', 'BuyerRegistrationNo', 'BuyerEmail', 'BuyerCellphone', 'ContactPersonName', 'BusinessActivity', 'Sector', 'IsActive', 'CreatedAt'],
        ...customers.map(customer => [
          customer.buyerNTNCNIC,
          customer.buyerNIC || '',
          customer.buyerNTN || '',
          customer.buyerBusinessName,
          customer.buyerProvince,
          customer.buyerAddress,
          customer.buyerRegistrationType,
          customer.buyerRegistrationNo || '',
          customer.buyerEmail || '',
          customer.buyerCellphone || '',
          customer.contactPersonName || '',
          customer.businessActivity?.join(';') || '',
          customer.sector?.join(';') || '',
          customer.isActive ? 'Active' : 'Inactive',
          customer.createdAt ? new Date(customer.createdAt).toLocaleDateString() : 'N/A'
        ])
      ]
    );
    
    showSnackbar('Customer data exported successfully', 'success');
  };

  const handleTemplateDownload = () => {
    downloadCSVFile(
      'customers_import_template.csv',
      [
        ['BuyerNTNCNIC', 'BuyerNIC', 'BuyerNTN', 'BuyerBusinessName', 'BuyerProvince', 'BuyerAddress', 'BuyerRegistrationType', 'BuyerRegistrationNo', 'BuyerEmail', 'BuyerCellphone', 'ContactPersonName'],
        [
          '1234567',
          '42101-1234567-1',
          '1234567-8',
          'Sample Customer',
          'Sindh',
          'Karachi',
          'Registered',
          'REG-001',
          'customer@example.com',
          '03001234567',
          'Ali Khan'
        ],
      ]
    );

    showSnackbar('Customer CSV template downloaded successfully', 'success');
  };

  const totalCustomers = customers.length;
  const activeCustomers = customers.filter(customer => customer.isActive).length;
  const inactiveCustomers = totalCustomers - activeCustomers;
  const uniqueRegistrationTypes = customers
    .map(customer => customer.buyerRegistrationType)
    .filter((type, index, array) => type && array.indexOf(type) === index)
    .length;

  // Only the registration types the current customers actually use
  const registrationTypeOptions = useMemo(
    () =>
      Array.from(
        new Set(customers.map((customer) => customer.buyerRegistrationType).filter(Boolean))
      ).sort((a, b) => a.localeCompare(b)),
    [customers]
  );

  const filteredCustomers = useMemo(
    () =>
      registrationTypeFilter === 'all'
        ? customers
        : customers.filter(
            (customer) => customer.buyerRegistrationType === registrationTypeFilter
          ),
    [customers, registrationTypeFilter]
  );

  const controls = useTableControls<Customer>({
    rows: filteredCustomers,
    searchFields: SEARCH_FIELDS,
    sortAccessors: SORT_ACCESSORS,
    initialSortKey: 'buyerBusinessName'
  });

  const selection = useRowSelection<Customer>({
    rows: controls.rows,
    pageRows: controls.pageRows,
    getId: CUSTOMER_ID
  });

  // Holds what is pending confirmation. Null means no dialog is open, which is
  // also the only state in which nothing can be deleted.
  const [pendingDelete, setPendingDelete] = useState<Customer[] | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [importErrors, setImportErrors] = useState<ImportError[]>([]);
  // Bumped after anything that could change the duplicate picture, so the
  // banner re-checks without reloading the page.
  const [duplicatesToken, setDuplicatesToken] = useState(0);



  return (
    <Box sx={{ p: 3 }}>
      {/* Header */}
      <Box sx={{ mb: 3, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <Typography variant="h4" component="h1" sx={{ fontWeight: 'bold' }}>
          Customer Management
        </Typography>
        <Button
          variant="contained"
          startIcon={<AddIcon />}
          onClick={handleAddCustomer}
          sx={{ borderRadius: 2 }}
        >
          Add Customer
        </Button>
      </Box>

      {/* Summary Cards */}
      <Grid container spacing={3} sx={{ mb: 3 }}>
        <Grid size={{ xs: 12, sm: 6, md: 3 }}>
          <Card>
            <CardContent>
              <Box sx={{ display: 'flex', alignItems: 'center' }}>
                <PersonIcon sx={{ fontSize: 40, color: 'primary.main', mr: 2 }} />
                <Box>
                  <Typography variant="h4" component="div">
                    {totalCustomers}
                  </Typography>
                  <Typography color="text.secondary">
                    Total Customers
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
                <GroupIcon sx={{ fontSize: 40, color: 'success.main', mr: 2 }} />
                <Box>
                  <Typography variant="h4" component="div">
                    {activeCustomers}
                  </Typography>
                  <Typography color="text.secondary">
                    Active Customers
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
                <PersonIcon sx={{ fontSize: 40, color: 'warning.main', mr: 2 }} />
                <Box>
                  <Typography variant="h4" component="div">
                    {inactiveCustomers}
                  </Typography>
                  <Typography color="text.secondary">
                    Inactive Customers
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
                <BusinessIcon sx={{ fontSize: 40, color: 'info.main', mr: 2 }} />
                <Box>
                  <Typography variant="h4" component="div">
                    {uniqueRegistrationTypes}
                  </Typography>
                  <Typography color="text.secondary">
                    Registration Types
                  </Typography>
                </Box>
              </Box>
            </CardContent>
          </Card>
        </Grid>
      </Grid>

      {/* Customers Table */}
      <Paper sx={{ borderRadius: 2, overflow: 'hidden' }}>
        <Box sx={{ p: 2, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <Typography variant="h6">Customer List</Typography>
          <Box sx={{ display: 'flex', gap: 1 }}>
            <Button
              variant="outlined"
              startIcon={<RefreshIcon />}
              onClick={fetchCustomers}
              disabled={loading}
              sx={{ borderRadius: 2 }}
            >
              Refresh
            </Button>
            <input
              accept=".csv"
              style={{ display: 'none' }}
              id="csv-upload-customers"
              type="file"
              onChange={handleCSVUpload}
              disabled={uploading}
            />
            <label htmlFor="csv-upload-customers">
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
              disabled={customers.length === 0}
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
            label="Search customers"
            placeholder="Business name, NTN, CNIC or contact"
            value={controls.search}
            onChange={(e) => controls.setSearch(e.target.value)}
            sx={{ minWidth: 300 }}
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
            label="Registration type"
            value={registrationTypeFilter}
            onChange={(e) => setRegistrationTypeFilter(e.target.value)}
            sx={{ minWidth: 200 }}
          >
            <MenuItem value="all">All types</MenuItem>
            {registrationTypeOptions.map((type) => (
              <MenuItem key={type} value={type}>
                {type}
              </MenuItem>
            ))}
          </TextField>

          <Box sx={{ flexGrow: 1 }} />

          <Typography variant="body2" color="text.secondary">
            {controls.rows.length} of {customers.length} customers
          </Typography>
        </Stack>

        <DuplicatesBanner
          target="customers"
          noun="customers"
          keyDescription="NTN/CNIC"
          refreshToken={duplicatesToken}
        />

        <SelectionToolbar
          selectedCount={selection.selectedCount}
          noun="customers"
          nounSingular="customer"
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
                    inputProps={{ 'aria-label': 'Select all customers on this page' }}
                  />
                </TableCell>
                <SortableTableCell columnKey="buyerNTNCNIC" label="NTN/CNIC" sort={controls} />
                <SortableTableCell columnKey="buyerNIC" label="NIC" sort={controls} />
                <SortableTableCell columnKey="buyerNTN" label="NTN" sort={controls} />
                <SortableTableCell columnKey="buyerRegistrationNo" label="Registration No" sort={controls} />
                <SortableTableCell columnKey="buyerBusinessName" label="Business Name" sort={controls} />
                <SortableTableCell columnKey="contactPersonName" label="Contact Person" sort={controls} />
                <SortableTableCell columnKey="businessActivity" label="Business Activity" sort={controls} />
                <SortableTableCell columnKey="sector" label="Sector" sort={controls} />
                <TableCell align="center" sx={{ fontWeight: 'bold' }}>Actions</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {controls.pageRows.map((customer) => (
                <TableRow
                  key={customer.id}
                  hover
                  selected={selection.isSelected(customer.id)}
                >
                  <TableCell padding="checkbox">
                    <Checkbox
                      color="primary"
                      checked={selection.isSelected(customer.id)}
                      onChange={() => selection.toggle(customer.id)}
                      inputProps={{
                        'aria-label': `Select ${customer.buyerBusinessName || customer.buyerNTNCNIC}`
                      }}
                    />
                  </TableCell>
                  <TableCell>{customer.buyerNTNCNIC}</TableCell>
                  <TableCell>{customer.buyerNIC || 'N/A'}</TableCell>
                  <TableCell>{customer.buyerNTN || 'N/A'}</TableCell>
                  <TableCell>{customer.buyerRegistrationNo || 'N/A'}</TableCell>
                  <TableCell>{customer.buyerBusinessName}</TableCell>
                   <TableCell>{customer.contactPersonName || 'N/A'}</TableCell>
                  <TableCell>
                    <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5 }}>
                      {customer.businessActivity?.map((activity) => (
                        <Chip key={activity} label={activity} size="small" />
                      )) || 'N/A'}
                    </Box>
                  </TableCell>
                  <TableCell>
                    <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5 }}>
                      {customer.sector?.map((sector) => (
                        <Chip key={sector} label={sector} size="small" />
                      )) || 'N/A'}
                    </Box>
                  </TableCell>
                  <TableCell align="center">
                    <IconButton 
                      size="small" 
                      color="primary"
                      onClick={() => handleEditCustomer(customer)}
                    >
                      <EditIcon />
                    </IconButton>
                    <IconButton size="small" color="error" onClick={() => confirmDeleteOne(customer)}>
                      <DeleteIcon />
                    </IconButton>
                  </TableCell>
                </TableRow>
              ))}
              {controls.pageRows.length === 0 && (
                <TableRow>
                  <TableCell colSpan={10} align="center" sx={{ py: 3 }}>
                    <Typography variant="body2" color="text.secondary">
                      {customers.length === 0
                        ? 'No customers found. Click "Add Customer" to create your first customer.'
                        : 'No customers match the current search or filters.'}
                    </Typography>
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </TableContainer>
        <TablePaginationControls pagination={controls} />
      </Paper>

      {/* Add/Edit Dialog */}
      <Dialog open={openDialog} onClose={handleCloseDialog} maxWidth="md" fullWidth>
        <DialogTitle>
          {selectedCustomer ? 'Edit Customer' : 'Add New Customer'}
        </DialogTitle>
        <DialogContent>
          <Grid container spacing={2} sx={{ mt: 1 }}>
            <Grid size={{ xs: 12, sm: 6 }}>
              <TextField
                fullWidth
                label="NTN/CNIC"
                value={formData.buyerNTNCNIC}
                onChange={(e) => setFormData({ ...formData, buyerNTNCNIC: e.target.value })}
              />
            </Grid>
            <Grid size={{ xs: 12, sm: 6 }}>
              <TextField
                fullWidth
                label="NIC"
                value={formData.buyerNIC}
                onChange={(e) => setFormData({ ...formData, buyerNIC: e.target.value })}
              />
            </Grid>
            <Grid size={{ xs: 12, sm: 6 }}>
              <TextField
                fullWidth
                label="NTN"
                value={formData.buyerNTN}
                onChange={(e) => setFormData({ ...formData, buyerNTN: e.target.value })}
              />
            </Grid>
            <Grid size={{ xs: 12, sm: 6 }}>
              <TextField
                fullWidth
                label="Registration No"
                value={formData.buyerRegistrationNo}
                onChange={(e) => setFormData({ ...formData, buyerRegistrationNo: e.target.value })}
              />
            </Grid>
            <Grid size={{ xs: 12, sm: 6 }}>
              <TextField
                fullWidth
                label="Business Name"
                value={formData.buyerBusinessName}
                onChange={(e) => setFormData({ ...formData, buyerBusinessName: e.target.value })}
              />
            </Grid>
           
            <Grid size={{ xs: 12, sm: 6 }}>
              <FormControl fullWidth>
                <InputLabel>Registration Type</InputLabel>
                <Select
                  value={formData.buyerRegistrationType}
                  label="Registration Type"
                  onChange={(e) => setFormData({ ...formData, buyerRegistrationType: e.target.value })}
                >
                  {registrationTypes.map((type) => (
                    <MenuItem key={type} value={type}>
                      {type}
                    </MenuItem>
                  ))}
                </Select>
              </FormControl>
            </Grid>
             <Grid size={{ xs: 12, sm: 6 }}>
              <TextField
                fullWidth
                label="Contact Person Name"
                value={formData.contactPersonName}
                onChange={(e) => setFormData({ ...formData, contactPersonName: e.target.value })}
                placeholder="Enter contact person name"
              />
            </Grid>
            
            <Grid size={{ xs: 12, sm: 6 }}>
              <TextField
                fullWidth
                label="Cellphone"
                value={formData.buyerCellphone}
                onChange={(e) => setFormData({ ...formData, buyerCellphone: e.target.value })}
              />
            </Grid>
           <Grid size={{ xs: 12, sm: 6 }}>
              <TextField
                fullWidth
                label="Email"
                type="email"
                value={formData.buyerEmail}
                onChange={(e) => setFormData({ ...formData, buyerEmail: e.target.value })}
              />
            </Grid>
             <Grid size={{ xs: 12, sm: 6 }}>
              <FormControl fullWidth>
                <InputLabel>Province</InputLabel>
                <Select
                  value={formData.buyerProvince}
                  label="Province"
                  onChange={(e) => setFormData({ ...formData, buyerProvince: e.target.value })}
                >
                  {provinces.map((province) => (
                    <MenuItem key={province} value={province}>
                      {province}
                    </MenuItem>
                  ))}
                </Select>
              </FormControl>
            </Grid>
            <Grid size={{ xs: 12 }}>
              <TextField
                fullWidth
                label="Address"
                multiline
                rows={3}
                value={formData.buyerAddress}
                onChange={(e) => setFormData({ ...formData, buyerAddress: e.target.value })}
                inputProps={{ 'data-allow-slash': 'true' }}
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
            
            {/* Applicable FBR Scenarios Display */}
            {applicableScenarios.length > 0 && (
              <Grid size={{ xs: 12 }}>
                <Box sx={{ mt: 2, p: 2, bgcolor: 'background.paper', border: '1px solid', borderColor: 'divider', borderRadius: 1 }}>
                  <Typography variant="subtitle2" gutterBottom color="primary">
                    Applicable FBR Tax Scenarios ({applicableScenarios.length})
                  </Typography>
                  <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5 }}>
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
                    These scenarios will be automatically applied based on the selected Business Activity and Sector combinations.
                  </Typography>
                </Box>
              </Grid>
            )}
          </Grid>
        </DialogContent>
        <DialogActions>
          <Button onClick={handleCloseDialog}>Cancel</Button>
          <Button variant="contained" onClick={handleSubmit}>
            {selectedCustomer ? 'Update' : 'Add'}
          </Button>
        </DialogActions>
      </Dialog>

      <ImportResultDialog
        open={importErrors.length > 0}
        noun="customers"
        errors={importErrors}
        onClose={() => setImportErrors([])}
      />

      {/* /api/customers deactivates rather than deletes (IsActive = 0), so the
          wording says so: nothing already invoiced to the customer is lost. */}
      <ConfirmDialog
        open={pendingDelete !== null}
        title={
          pendingDelete && pendingDelete.length > 1
            ? `Delete ${pendingDelete.length} customers?`
            : 'Delete this customer?'
        }
        message={
          pendingDelete && pendingDelete.length > 1
            ? 'These customers will be removed from the list:'
            : 'This customer will be removed from the list:'
        }
        names={(pendingDelete || []).map(
          (customer) => `${customer.buyerBusinessName} — ${customer.buyerNTNCNIC}`
        )}
        warning="Past invoices raised to the customer are kept. The customer is deactivated, not erased, but it will no longer be selectable on a new invoice."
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

export default Customers;
